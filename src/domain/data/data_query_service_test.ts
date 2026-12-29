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

import {
  assert,
  assertEquals,
  assertNotEquals,
  assertRejects,
  assertStrictEquals,
  assertStringIncludes,
  assertThrows,
} from "@std/assert";
import { dirname, join } from "@std/path";
import { ensureDirSync } from "@std/fs";
import { stringify as stringifyYaml } from "@std/yaml";
import {
  type CatalogRow,
  type CatalogRowSource,
  CatalogStore,
  ITERATE_PAGE_SIZE,
  MAX_OPEN_SNAPSHOTS,
} from "../../infrastructure/persistence/catalog_store.ts";
import { withSpan } from "../../infrastructure/tracing/mod.ts";
import { FileSystemUnifiedDataRepository } from "../../infrastructure/persistence/unified_data_repository.ts";
import {
  assertDataQueryArguments,
  computeLatestFlags,
  createQueryEnvironment,
  type DataQueryOptions,
  DataQueryService,
  type ForeignContentFetcher,
  type ModelReferenceResolver,
  type QueryView,
  QueryViewRefusal,
  type ResolvedModelReference,
} from "./data_query_service.ts";
import { QUERY_FIELD_TYPES } from "./query_field_types.ts";
import { SECRET_OPERATION_UNSUPPORTED } from "../expressions/errors.ts";
import type { DataRecord } from "./data_record.ts";
import { createNamespace } from "./namespace.ts";
import { UserError } from "../errors.ts";
import { BinaryContentPredicateError } from "./binary_content_predicate_error.ts";
import { ModelType } from "../models/model_type.ts";
import { Data } from "./data.ts";
import { createQuerySort, type QueryCursorPosition } from "./query_sort.ts";
import { waitFor } from "@swamp-club/swamp-testing";
import {
  findSpan,
  isChildOf,
  withCapturedSpans,
} from "../../infrastructure/tracing/span_test_helpers.ts";
import {
  ResourceLoadGuard,
  ResourceTooLargeToLoadError,
} from "./resource_load_guard.ts";

function makeRow(overrides: Partial<CatalogRow> = {}): CatalogRow {
  return {
    namespace: "",
    type_normalized: "test-model",
    model_id: "model-001",
    data_name: "my-data",
    id: "00000000-0000-1000-8000-000000000001",
    version: 1,
    is_latest: 1,
    model_name: "ingest",
    spec_name: "result",
    data_type: "resource",
    content_type: "application/json",
    lifetime: "infinite",
    garbage_collection: "10",
    lifecycle: "active",
    owner_type: "model-method",
    streaming: 0,
    size: 256,
    created_at: "2026-01-01T00:00:00.000Z",
    tags: '{"type":"resource","specName":"result","modelName":"ingest"}',
    owner_ref: "",
    workflow_run_id: "",
    workflow_name: "",
    job_name: "",
    step_name: "",
    source: "",
    ...overrides,
    is_step_latest: overrides.is_step_latest ?? overrides.is_latest ?? 1,
  };
}

function cleanupOnDispose(catalog: CatalogStore, dir: string): Disposable {
  return {
    [Symbol.dispose]() {
      catalog.close();
      try {
        Deno.removeSync(dir, { recursive: true });
      } catch (error) {
        // Windows refuses while V8 still holds the SQLite handle.
        if (Deno.build.os !== "windows") throw error;
      }
    },
  };
}

function setupTest(): {
  catalog: CatalogStore;
  service: DataQueryService;
  dir: string;
} & Disposable {
  const dir = Deno.makeTempDirSync({ prefix: "swamp-query-test-" });
  const dbPath = join(dir, ".swamp", "data", "_catalog.db");
  const catalog = new CatalogStore(dbPath);
  catalog.markPopulated(); // Pre-mark to avoid backfill
  const dataRepo = new FileSystemUnifiedDataRepository(dir, undefined, catalog);
  const service = new DataQueryService(catalog, dataRepo);
  return { catalog, service, dir, ...cleanupOnDispose(catalog, dir) };
}

Deno.test("DataQueryService: basic modelName filter", () => {
  using t = setupTest();
  const { catalog, service } = t;
  catalog.upsert(makeRow({ model_name: "ingest" }));
  catalog.upsert(
    makeRow({
      data_name: "other",
      model_name: "scanner",
      id: "data-uuid-002",
    }),
  );

  const results = service.querySync('modelName == "ingest"') as DataRecord[];
  assertEquals(results.length, 1);
  assertEquals(results[0].modelName, "ingest");
  assertEquals(results[0].name, "my-data");
  catalog.close();
});

Deno.test("DataQueryService: compound predicate", () => {
  using t = setupTest();
  const { catalog, service } = t;
  catalog.upsert(makeRow({ model_name: "ingest", spec_name: "result" }));
  catalog.upsert(
    makeRow({
      data_name: "other",
      model_name: "ingest",
      spec_name: "raw",
      id: "data-uuid-002",
    }),
  );

  const results = service.querySync(
    'modelName == "ingest" && specName == "result"',
  ) as DataRecord[];
  assertEquals(results.length, 1);
  assertEquals(results[0].specName, "result");
  catalog.close();
});

Deno.test("DataQueryService: garbageCollection filters count and duration policies", () => {
  using t = setupTest();
  const { catalog, service } = t;
  catalog.upsert(makeRow({ data_name: "count", garbage_collection: "5" }));
  catalog.upsert(
    makeRow({
      data_name: "duration",
      garbage_collection: "7d",
      id: "data-uuid-002",
    }),
  );

  const names = (predicate: string) =>
    (service.querySync(predicate) as DataRecord[]).map((r) => r.name).sort();

  assertEquals(names("garbageCollection == 5"), ["count"]);
  assertEquals(names('garbageCollection == "7d"'), ["duration"]);
  // Ordering a duration row against an int throws, which skips that row;
  // the type guard keeps the comparison to count policies.
  assertEquals(
    names("type(garbageCollection) != string && garbageCollection < 10"),
    ["count"],
  );
  assertEquals(
    service.querySync('name == "duration"', { select: "garbageCollection" }),
    ["7d"],
  );
  catalog.close();
});

Deno.test("DataQueryService: specName equality filters through the SQL pushdown", () => {
  using t = setupTest();
  const { catalog, service } = t;
  catalog.upsert(makeRow({ spec_name: "result" }));
  catalog.upsert(
    makeRow({ data_name: "other", spec_name: "raw", id: "data-uuid-002" }),
  );

  const results = service.querySync(
    'specName == "raw" && size > 0',
  ) as DataRecord[];
  assertEquals(results.map((r) => r.name), ["other"]);
  catalog.close();
});

function seedLifecycleRows(catalog: CatalogStore): void {
  catalog.upsert(makeRow({ data_name: "live", id: "uuid-live" }));
  catalog.upsert(
    makeRow({ data_name: "gone", id: "uuid-gone", version: 1, is_latest: 0 }),
  );
  catalog.upsert(
    makeRow({
      data_name: "gone",
      id: "uuid-gone",
      version: 2,
      lifecycle: "deleted",
    }),
  );
  catalog.upsert(
    makeRow({ data_name: "unknown", id: "uuid-unknown", lifecycle: "" }),
  );
}

function queryVersions(service: DataQueryService, predicate: string): string[] {
  return (service.querySync(predicate) as DataRecord[])
    .map((r) => `${r.name}@${r.version}:${r.lifecycle}`)
    .sort();
}

Deno.test("DataQueryService: lifecycle == active leaves out a deleted resource that the default query returns (swamp-club#3706)", () => {
  using t = setupTest();
  const { catalog, service } = t;
  seedLifecycleRows(catalog);

  assertEquals(queryVersions(service, "true"), [
    "gone@2:deleted",
    "live@1:active",
    "unknown@1:",
  ]);
  assertEquals(queryVersions(service, 'lifecycle == "active"'), [
    "live@1:active",
  ]);
  assertEquals(queryVersions(service, 'lifecycle != "deleted"'), [
    "live@1:active",
    "unknown@1:",
  ]);
  assertEquals(queryVersions(service, 'lifecycle == "deleted"'), [
    "gone@2:deleted",
  ]);
  catalog.close();
});

Deno.test("DataQueryService: lifecycle pushdown returns the same rows as CEL evaluation (swamp-club#3706)", () => {
  using t = setupTest();
  const { catalog, service } = t;
  seedLifecycleRows(catalog);

  // `|| false` keeps the equality out of the top-level conjuncts, so the
  // second predicate of each pair is evaluated per row with no pushdown.
  const pairs: [string, string, string[]][] = [
    ['lifecycle == "active"', '(lifecycle == "active" || false)', [
      "live@1:active",
    ]],
    [
      'lifecycle == "active" || name == "gone"',
      '(lifecycle == "active" || false) || name == "gone"',
      ["gone@2:deleted", "live@1:active"],
    ],
    // lifecycle is per version: past latest, a deleted resource's earlier
    // active version matches.
    [
      'lifecycle == "active" && isLatest == false',
      '(lifecycle == "active" || false) && isLatest == false',
      ["gone@1:active"],
    ],
  ];
  for (const [pushed, unpushed, expected] of pairs) {
    assertEquals(queryVersions(service, pushed), expected, pushed);
    assertEquals(queryVersions(service, unpushed), expected, unpushed);
  }
  catalog.close();
});

Deno.test("DataQueryService.specNameFallback: swaps name for specName and keeps scoping", () => {
  using t = setupTest();
  const { catalog, service } = t;
  assertEquals(
    service.specNameFallback(
      'workflowRunId == "run-1" && name == "classification"',
    ),
    {
      specNamePredicate:
        'workflowRunId == "run-1" && specName == "classification"',
      namePredicate: 'workflowRunId == "run-1" && name == "classification"',
      droppedConjuncts: false,
    },
  );
  assertEquals(service.specNameFallback('modelName == "m"'), null);
  assertEquals(service.specNameFallback("name == "), null, "unparseable");
  catalog.close();
});

Deno.test("DataQueryService: tag filter", () => {
  using t = setupTest();
  const { catalog, service } = t;
  catalog.upsert(
    makeRow({
      tags: '{"type":"resource","env":"prod"}',
    }),
  );
  catalog.upsert(
    makeRow({
      data_name: "staging",
      id: "data-uuid-002",
      tags: '{"type":"resource","env":"staging"}',
    }),
  );

  const results = service.querySync('tags.env == "prod"') as DataRecord[];
  assertEquals(results.length, 1);
  assertEquals(results[0].tags["env"], "prod");
  catalog.close();
});

Deno.test("DataQueryService: missing tag is lenient (no error)", () => {
  using t = setupTest();
  const { catalog, service } = t;
  catalog.upsert(
    makeRow({
      tags: '{"type":"resource"}',
    }),
  );

  const results = service.querySync('tags.env == "prod"') as DataRecord[];
  assertEquals(results.length, 0);
  catalog.close();
});

Deno.test("DataQueryService: unknown root field produces error", () => {
  using t = setupTest();
  const { service, catalog } = t;
  catalog.upsert(makeRow());

  assertThrows(
    () => service.querySync('modelname == "ingest"'),
    UserError,
    'Unknown field "modelname"',
  );
  catalog.close();
});

Deno.test("DataQueryService: limit stops early", () => {
  using t = setupTest();
  const { catalog, service } = t;
  for (let i = 0; i < 10; i++) {
    catalog.upsert(
      makeRow({
        data_name: `data-${i}`,
        id: `uuid-${i}`,
        model_name: "ingest",
      }),
    );
  }

  const results = service.querySync('modelName == "ingest"', {
    limit: 3,
  }) as DataRecord[];
  assertEquals(results.length, 3);
  catalog.close();
});

Deno.test("DataQueryService: empty results", () => {
  using t = setupTest();
  const { catalog, service } = t;
  catalog.upsert(makeRow({ model_name: "ingest" }));

  const results = service.querySync(
    'modelName == "nonexistent"',
  ) as DataRecord[];
  assertEquals(results.length, 0);
  catalog.close();
});

Deno.test("DataQueryService: boolean and numeric fields", () => {
  using t = setupTest();
  const { catalog, service } = t;
  catalog.upsert(makeRow({ streaming: 1, size: 1000 }));
  catalog.upsert(
    makeRow({
      data_name: "small",
      id: "uuid-2",
      streaming: 0,
      size: 50,
    }),
  );

  const streamingResults = service.querySync(
    "streaming == true",
  ) as DataRecord[];
  assertEquals(streamingResults.length, 1);
  assertEquals(streamingResults[0].streaming, true);

  const sizeResults = service.querySync("size > 500") as DataRecord[];
  assertEquals(sizeResults.length, 1);
  assertEquals(sizeResults[0].size, 1000);
  catalog.close();
});

Deno.test("DataQueryService: version filter", () => {
  using t = setupTest();
  const { catalog, service } = t;
  catalog.upsert(makeRow({ version: 1, data_name: "a", id: "u1" }));
  catalog.upsert(makeRow({ version: 5, data_name: "b", id: "u2" }));

  const results = service.querySync("version > 3") as DataRecord[];
  assertEquals(results.length, 1);
  assertEquals(results[0].version, 5);
  catalog.close();
});

Deno.test("DataQueryService: OR predicate", () => {
  using t = setupTest();
  const { catalog, service } = t;
  catalog.upsert(
    makeRow({ spec_name: "result", data_name: "a", id: "u1" }),
  );
  catalog.upsert(
    makeRow({ spec_name: "summary", data_name: "b", id: "u2" }),
  );
  catalog.upsert(
    makeRow({ spec_name: "raw", data_name: "c", id: "u3" }),
  );

  const results = service.querySync(
    'specName == "result" || specName == "summary"',
  );
  assertEquals(results.length, 2);
  catalog.close();
});

Deno.test("DataQueryService: attributes filter with content on disk", () => {
  const dir = Deno.makeTempDirSync({ prefix: "swamp-query-attr-test-" });
  const dbPath = join(dir, ".swamp", "data", "_catalog.db");
  const catalog = new CatalogStore(dbPath);
  using _cleanup = cleanupOnDispose(catalog, dir);
  catalog.markPopulated();

  const dataDir = join(
    dir,
    ".swamp",
    "data",
    "test-model",
    "model-001",
    "my-data",
    "1",
  );
  ensureDirSync(dataDir);
  Deno.writeTextFileSync(
    join(dataDir, "raw"),
    JSON.stringify({ status: "failed", count: 42 }),
  );
  Deno.writeTextFileSync(
    join(dataDir, "metadata.yaml"),
    stringifyYaml({
      name: "my-data",
      id: "00000000-0000-1000-8000-000000000001",
      version: 1,
      contentType: "application/json",
      lifetime: "infinite",
      garbageCollection: 10,
      streaming: false,
      tags: { type: "resource", specName: "result", modelName: "ingest" },
      ownerDefinition: { ownerType: "model-method", ownerRef: "test" },
      createdAt: "2026-01-01T00:00:00.000Z",
    }),
  );
  Deno.writeTextFileSync(
    join(dir, ".swamp", "data", "test-model", "model-001", "my-data", "latest"),
    "1",
  );

  catalog.upsert(makeRow());

  const dataRepo = new FileSystemUnifiedDataRepository(dir, undefined, catalog);
  const service = new DataQueryService(catalog, dataRepo);

  const results = service.querySync(
    'attributes.status == "failed"',
  ) as DataRecord[];
  assertEquals(results.length, 1);
  assertEquals(results[0].attributes["status"], "failed");
  assertEquals(results[0].attributes["count"], 42);
  catalog.close();
});

Deno.test("DataQueryService: no-attributes predicate hydrates matched results", () => {
  const dir = Deno.makeTempDirSync({ prefix: "swamp-query-hydrate-" });
  const dbPath = join(dir, ".swamp", "data", "_catalog.db");
  const catalog = new CatalogStore(dbPath);
  using _cleanup = cleanupOnDispose(catalog, dir);
  catalog.markPopulated();

  const dataDir = join(
    dir,
    ".swamp",
    "data",
    "test-model",
    "model-001",
    "my-data",
    "1",
  );
  ensureDirSync(dataDir);
  Deno.writeTextFileSync(
    join(dataDir, "raw"),
    JSON.stringify({ status: "ok", count: 7 }),
  );
  Deno.writeTextFileSync(
    join(dataDir, "metadata.yaml"),
    stringifyYaml({
      name: "my-data",
      id: "00000000-0000-1000-8000-000000000001",
      version: 1,
      contentType: "application/json",
      lifetime: "infinite",
      garbageCollection: 10,
      streaming: false,
      tags: { type: "resource", specName: "result", modelName: "ingest" },
      ownerDefinition: { ownerType: "model-method", ownerRef: "test" },
      createdAt: "2026-01-01T00:00:00.000Z",
    }),
  );
  Deno.writeTextFileSync(
    join(dir, ".swamp", "data", "test-model", "model-001", "my-data", "latest"),
    "1",
  );

  catalog.upsert(makeRow());
  const dataRepo = new FileSystemUnifiedDataRepository(dir, undefined, catalog);
  const service = new DataQueryService(catalog, dataRepo);

  const results = service.querySync('modelName == "ingest"') as DataRecord[];
  assertEquals(results.length, 1);
  assertEquals(results[0].attributes["status"], "ok");
  assertEquals(results[0].attributes["count"], 7);
  catalog.close();
});

Deno.test("DataQueryService: select projection skips hydration", () => {
  using t = setupTest();
  const { catalog, service } = t;
  catalog.upsert(makeRow({ content_type: "application/json" }));

  const results = service.querySync('modelName == "ingest"', {
    select: "name",
  }) as string[];
  assertEquals(results.length, 1);
  assertEquals(results[0], "my-data");
  catalog.close();
});

Deno.test("DataQueryService: select loads attributes for map literal projection", () => {
  const dir = Deno.makeTempDirSync({ prefix: "swamp-query-select-attr-" });
  const dbPath = join(dir, ".swamp", "data", "_catalog.db");
  const catalog = new CatalogStore(dbPath);
  using _cleanup = cleanupOnDispose(catalog, dir);
  catalog.markPopulated();

  const dataDir = join(
    dir,
    ".swamp",
    "data",
    "test-model",
    "model-001",
    "my-data",
    "1",
  );
  ensureDirSync(dataDir);
  Deno.writeTextFileSync(
    join(dataDir, "raw"),
    JSON.stringify({ kernel: "6.1.0", hostname: "test-host" }),
  );
  Deno.writeTextFileSync(
    join(dataDir, "metadata.yaml"),
    stringifyYaml({
      name: "my-data",
      id: "00000000-0000-1000-8000-000000000001",
      version: 1,
      contentType: "application/json",
      lifetime: "infinite",
      garbageCollection: 10,
      streaming: false,
      tags: { type: "resource", specName: "result", modelName: "ingest" },
      ownerDefinition: { ownerType: "model-method", ownerRef: "test" },
      createdAt: "2026-01-01T00:00:00.000Z",
    }),
  );
  Deno.writeTextFileSync(
    join(dir, ".swamp", "data", "test-model", "model-001", "my-data", "latest"),
    "1",
  );

  catalog.upsert(makeRow());

  const dataRepo = new FileSystemUnifiedDataRepository(dir, undefined, catalog);
  const service = new DataQueryService(catalog, dataRepo);

  // the filter does not reference attributes but select does; attributes must
  // still load or CEL throws "No such key"
  const selectExpr = '{"name": name, "kernel": attributes.kernel}';
  const results = service.querySync('modelName == "ingest"', {
    select: selectExpr,
  });
  assertEquals(results.length, 1);
  const projected = results[0] as Record<string, unknown>;
  assertEquals(projected["name"], "my-data");
  assertEquals(projected["kernel"], "6.1.0");
  catalog.close();
});

Deno.test("DataQueryService: select coerces CEL BigInt to number", () => {
  const dir = Deno.makeTempDirSync({ prefix: "swamp-query-select-bigint-" });
  const dbPath = join(dir, ".swamp", "data", "_catalog.db");
  const catalog = new CatalogStore(dbPath);
  using _cleanup = cleanupOnDispose(catalog, dir);
  catalog.markPopulated();

  const dataDir = join(
    dir,
    ".swamp",
    "data",
    "test-model",
    "model-001",
    "my-data",
    "1",
  );
  ensureDirSync(dataDir);
  Deno.writeTextFileSync(
    join(dataDir, "raw"),
    JSON.stringify({ items: ["a", "b", "c"] }),
  );
  Deno.writeTextFileSync(
    join(dataDir, "metadata.yaml"),
    stringifyYaml({
      name: "my-data",
      id: "00000000-0000-1000-8000-000000000001",
      version: 1,
      contentType: "application/json",
      lifetime: "infinite",
      garbageCollection: 10,
      streaming: false,
      tags: { type: "resource", specName: "result", modelName: "ingest" },
      ownerDefinition: { ownerType: "model-method", ownerRef: "test" },
      createdAt: "2026-01-01T00:00:00.000Z",
    }),
  );
  Deno.writeTextFileSync(
    join(dir, ".swamp", "data", "test-model", "model-001", "my-data", "latest"),
    "1",
  );

  catalog.upsert(makeRow());

  const dataRepo = new FileSystemUnifiedDataRepository(dir, undefined, catalog);
  const service = new DataQueryService(catalog, dataRepo);

  const results = service.querySync('modelName == "ingest"', {
    select: "attributes.items.size()",
  });
  assertEquals(results.length, 1);
  assertEquals(results[0], 3);
  assertEquals(typeof results[0], "number");

  const mapResults = service.querySync('modelName == "ingest"', {
    select: '{"len": attributes.items.size()}',
  });
  assertEquals(mapResults.length, 1);
  const projected = mapResults[0] as Record<string, unknown>;
  assertEquals(projected["len"], 3);
  assertEquals(typeof projected["len"], "number");

  catalog.close();
});

Deno.test("DataQueryService: backfill triggers on unpopulated catalog", async () => {
  const dir = Deno.makeTempDirSync({ prefix: "swamp-query-backfill-" });
  const dbPath = join(dir, ".swamp", "data", "_catalog.db");
  const catalog = new CatalogStore(dbPath);
  using _cleanup = cleanupOnDispose(catalog, dir);

  const dataDir = join(
    dir,
    ".swamp",
    "data",
    "test-model",
    "model-001",
    "my-data",
    "1",
  );
  ensureDirSync(dataDir);
  Deno.writeTextFileSync(
    join(dataDir, "raw"),
    JSON.stringify({ hello: "world" }),
  );
  Deno.writeTextFileSync(
    join(dataDir, "metadata.yaml"),
    stringifyYaml({
      name: "my-data",
      id: "00000000-0000-1000-8000-000000000001",
      version: 1,
      contentType: "application/json",
      lifetime: "infinite",
      garbageCollection: 10,
      streaming: false,
      tags: { type: "resource", specName: "result", modelName: "ingest" },
      ownerDefinition: { ownerType: "model-method", ownerRef: "test" },
      createdAt: "2026-01-01T00:00:00.000Z",
    }),
  );
  Deno.writeTextFileSync(
    join(dir, ".swamp", "data", "test-model", "model-001", "my-data", "latest"),
    "1",
  );

  const dataRepo = new FileSystemUnifiedDataRepository(dir, undefined, catalog);
  const service = new DataQueryService(catalog, dataRepo);

  const results = await service.query('modelName == "ingest"') as DataRecord[];
  assertEquals(results.length, 1);
  assertEquals(results[0].modelName, "ingest");
  assertEquals(results[0].garbageCollection, 10, "backfill carries GC");
  assertEquals(catalog.isPopulated(), true);
  catalog.close();
});

Deno.test("DataQueryService: backfill preserves catalog rows the walk cannot see", async () => {
  const dir = Deno.makeTempDirSync({
    prefix: "swamp-query-backfill-preserve-",
  });
  const dbPath = join(dir, ".swamp", "data", "_catalog.db");
  const catalog = new CatalogStore(dbPath);
  using _cleanup = cleanupOnDispose(catalog, dir);

  catalog.upsert(makeRow({
    data_name: "remote-only",
    id: "00000000-0000-1000-8000-000000000099",
  }));

  const dataDir = join(
    dir,
    ".swamp",
    "data",
    "test-model",
    "model-001",
    "on-disk",
    "1",
  );
  ensureDirSync(dataDir);
  Deno.writeTextFileSync(
    join(dataDir, "raw"),
    JSON.stringify({ found: true }),
  );
  Deno.writeTextFileSync(
    join(dataDir, "metadata.yaml"),
    stringifyYaml({
      name: "on-disk",
      id: "00000000-0000-1000-8000-000000000002",
      version: 1,
      contentType: "application/json",
      lifetime: "infinite",
      garbageCollection: 10,
      streaming: false,
      tags: { type: "resource", specName: "result", modelName: "ingest" },
      ownerDefinition: { ownerType: "model-method", ownerRef: "test" },
      createdAt: "2026-01-01T00:00:00.000Z",
    }),
  );
  Deno.writeTextFileSync(
    join(dir, ".swamp", "data", "test-model", "model-001", "on-disk", "latest"),
    "1",
  );

  const dataRepo = new FileSystemUnifiedDataRepository(dir, undefined, catalog);
  const service = new DataQueryService(catalog, dataRepo);

  // Backfill runs — the walk finds "on-disk" but NOT "remote-only".
  // With additive upsert, "remote-only" must survive.
  const results = await service.query("true") as DataRecord[];
  const names = results.map((r) => r.name).sort();
  assertEquals(names, ["on-disk", "remote-only"]);
  assertEquals(catalog.isPopulated(), true);
  catalog.close();
});

function writeBackfillVersions(
  dir: string,
  versions: number[],
  { marker, withoutRaw = [] }: { marker?: number; withoutRaw?: number[] },
): void {
  const dataNameDir = join(
    dir,
    ".swamp",
    "data",
    "test-model",
    "model-001",
    "my-data",
  );
  for (const version of versions) {
    const versionDir = join(dataNameDir, String(version));
    ensureDirSync(versionDir);
    if (!withoutRaw.includes(version)) {
      Deno.writeTextFileSync(
        join(versionDir, "raw"),
        JSON.stringify({ version }),
      );
    }
    Deno.writeTextFileSync(
      join(versionDir, "metadata.yaml"),
      stringifyYaml({
        name: "my-data",
        id: "00000000-0000-1000-8000-000000000001",
        version,
        contentType: "application/json",
        lifetime: "infinite",
        garbageCollection: 10,
        streaming: false,
        tags: { type: "resource", specName: "result", modelName: "ingest" },
        ownerDefinition: { ownerType: "model-method", ownerRef: "test" },
        createdAt: "2026-01-01T00:00:00.000Z",
      }),
    );
  }
  if (marker !== undefined) {
    Deno.writeTextFileSync(join(dataNameDir, "latest"), String(marker));
  }
}

function backfilledRows(catalog: CatalogStore): string[] {
  return [...catalog.iterate()]
    .filter((row) => row.data_name === "my-data")
    .sort((a, b) => a.version - b.version)
    .map((row) => `${row.version}:${row.is_latest}`);
}

Deno.test("DataQueryService: backfill leaves out a version above the latest marker (swamp-club#4134)", async () => {
  const dir = Deno.makeTempDirSync({ prefix: "swamp-query-backfill-crash-" });
  const catalog = new CatalogStore(join(dir, ".swamp", "data", "_catalog.db"));
  using _cleanup = cleanupOnDispose(catalog, dir);
  // Version 4 is a save that died after metadata.yaml, before raw and the
  // marker.
  writeBackfillVersions(dir, [1, 2, 3, 4], { marker: 3, withoutRaw: [4] });

  const service = new DataQueryService(
    catalog,
    new FileSystemUnifiedDataRepository(dir, undefined, catalog),
  );
  const results = await service.query('name == "my-data"') as DataRecord[];

  assertEquals(results.map((r) => [r.version, r.isLatest]), [[3, true]]);
  assertEquals(backfilledRows(catalog), ["1:0", "2:0", "3:1"]);
});

Deno.test("DataQueryService: sync backfill leaves out a version above the latest marker (swamp-club#4134)", () => {
  const dir = Deno.makeTempDirSync({
    prefix: "swamp-query-backfill-crash-sync-",
  });
  const catalog = new CatalogStore(join(dir, ".swamp", "data", "_catalog.db"));
  using _cleanup = cleanupOnDispose(catalog, dir);
  writeBackfillVersions(dir, [1, 2, 3, 4], { marker: 3, withoutRaw: [4] });

  const service = new DataQueryService(
    catalog,
    new FileSystemUnifiedDataRepository(dir, undefined, catalog),
  );
  const results = service.querySync('name == "my-data"') as DataRecord[];

  assertEquals(results.map((r) => [r.version, r.isLatest]), [[3, true]]);
  assertEquals(backfilledRows(catalog), ["1:0", "2:0", "3:1"]);
});

Deno.test("DataQueryService: backfill without a latest marker indexes every version", async () => {
  const dir = Deno.makeTempDirSync({ prefix: "swamp-query-backfill-nomark-" });
  const catalog = new CatalogStore(join(dir, ".swamp", "data", "_catalog.db"));
  using _cleanup = cleanupOnDispose(catalog, dir);
  writeBackfillVersions(dir, [1, 2], {});

  const service = new DataQueryService(
    catalog,
    new FileSystemUnifiedDataRepository(dir, undefined, catalog),
  );
  await service.query("true");

  assertEquals(backfilledRows(catalog), ["1:0", "2:1"]);
});

Deno.test("DataQueryService: backfill stamps the repo namespace onto rebuilt rows", async () => {
  const dir = Deno.makeTempDirSync({ prefix: "swamp-query-backfill-ns-" });
  const dbPath = join(dir, ".swamp", "data", "_catalog.db");
  const catalog = new CatalogStore(dbPath);
  using _cleanup = cleanupOnDispose(catalog, dir);

  const dataDir = join(
    dir,
    ".swamp",
    "data",
    "test-model",
    "model-001",
    "my-data",
    "1",
  );
  ensureDirSync(dataDir);
  Deno.writeTextFileSync(
    join(dataDir, "raw"),
    JSON.stringify({ hello: "world" }),
  );
  Deno.writeTextFileSync(
    join(dataDir, "metadata.yaml"),
    stringifyYaml({
      name: "my-data",
      id: "00000000-0000-1000-8000-000000000001",
      version: 1,
      contentType: "application/json",
      lifetime: "infinite",
      garbageCollection: 10,
      streaming: false,
      tags: { type: "resource", specName: "result", modelName: "ingest" },
      ownerDefinition: { ownerType: "model-method", ownerRef: "test" },
      createdAt: "2026-01-01T00:00:00.000Z",
    }),
  );
  Deno.writeTextFileSync(
    join(dir, ".swamp", "data", "test-model", "model-001", "my-data", "latest"),
    "1",
  );

  // Repo configured with a non-solo namespace — the backfill must stamp it.
  const dataRepo = new FileSystemUnifiedDataRepository(
    dir,
    undefined,
    catalog,
    undefined,
    undefined,
    createNamespace("infra"),
  );
  const service = new DataQueryService(catalog, dataRepo);

  const results = await service.query('modelName == "ingest"') as DataRecord[];
  assertEquals(results.length, 1);
  assertEquals(results[0].namespace, "infra");
  catalog.close();
});

function seedVersions(catalog: CatalogStore): void {
  catalog.upsert(
    makeRow({ version: 1, is_latest: 0, id: "u1", size: 100 }),
  );
  catalog.upsert(
    makeRow({ version: 2, is_latest: 0, id: "u2", size: 200 }),
  );
  catalog.upsert(
    makeRow({ version: 3, is_latest: 1, id: "u3", size: 300 }),
  );
}

Deno.test("DataQueryService: predicate without version or isLatest returns latest only", () => {
  using t = setupTest();
  const { catalog, service } = t;
  seedVersions(catalog);

  const results = service.querySync('modelName == "ingest"') as DataRecord[];
  assertEquals(results.length, 1);
  assertEquals(results[0].version, 3);
  assertEquals(results[0].isLatest, true);
  catalog.close();
});

Deno.test("DataQueryService: predicate referencing version opts into history", () => {
  using t = setupTest();
  const { catalog, service } = t;
  seedVersions(catalog);

  const all = service.querySync("version >= 0") as DataRecord[];
  assertEquals(all.length, 3);
  assertEquals(all.map((r) => r.version).sort(), [1, 2, 3]);

  const exact = service.querySync("version == 2") as DataRecord[];
  assertEquals(exact.length, 1);
  assertEquals(exact[0].version, 2);
  assertEquals(exact[0].isLatest, false);

  const range = service.querySync("version > 1") as DataRecord[];
  assertEquals(range.length, 2);
  assertEquals(range.map((r) => r.version).sort(), [2, 3]);
  catalog.close();
});

Deno.test("DataQueryService: isLatest in predicate composes with version filter", () => {
  using t = setupTest();
  const { catalog, service } = t;
  seedVersions(catalog);

  const results = service.querySync(
    "isLatest == true && version > 1",
  ) as DataRecord[];
  assertEquals(results.length, 1);
  assertEquals(results[0].version, 3);
  catalog.close();
});

Deno.test("DataQueryService: string literal containing 'version' does not opt into history", () => {
  using t = setupTest();
  const { catalog, service } = t;
  catalog.upsert(
    makeRow({
      data_name: "version-report",
      version: 1,
      is_latest: 0,
      id: "vr1",
    }),
  );
  catalog.upsert(
    makeRow({
      data_name: "version-report",
      version: 2,
      is_latest: 1,
      id: "vr2",
    }),
  );

  const results = service.querySync(
    'name == "version-report"',
  ) as DataRecord[];
  assertEquals(results.length, 1);
  assertEquals(results[0].version, 2);
  catalog.close();
});

Deno.test("DataQueryService: explicit isLatest == false returns non-latest versions", () => {
  using t = setupTest();
  const { catalog, service } = t;
  seedVersions(catalog);

  const results = service.querySync("isLatest == false") as DataRecord[];
  assertEquals(results.length, 2);
  assertEquals(results.map((r) => r.version).sort(), [1, 2]);
  catalog.close();
});

Deno.test("DataQueryService: select version projection with history opt-in", () => {
  using t = setupTest();
  const { catalog, service } = t;
  seedVersions(catalog);

  const versions = service.querySync("version >= 0", {
    select: "version",
  }) as number[];
  assertEquals(versions.slice().sort((a, b) => a - b), [1, 2, 3]);
  catalog.close();
});

Deno.test("DataQueryService: select version without history opt-in returns latest only", () => {
  using t = setupTest();
  const { catalog, service } = t;
  seedVersions(catalog);

  // Projection alone is NOT enough to opt into history.
  const versions = service.querySync('modelName == "ingest"', {
    select: "version",
  }) as number[];
  assertEquals(versions, [3]);
  catalog.close();
});

Deno.test("DataQueryService: catalog backfill works with metadata-only files (no raw)", async () => {
  const dir = Deno.makeTempDirSync({ prefix: "swamp-lazy-hydration-test-" });
  try {
    const dataDir = join(
      dir,
      ".swamp",
      "data",
      "test",
      "model",
      "my-model-id",
      "lazy-data",
      "1",
    );
    ensureDirSync(dataDir);

    const metadata = {
      name: "lazy-data",
      id: "00000000-0000-1000-8000-000000000001",
      version: 1,
      contentType: "application/json",
      lifetime: "infinite",
      garbageCollection: 100,
      streaming: false,
      tags: { type: "resource", specName: "result", modelName: "lazy-model" },
      ownerDefinition: {
        ownerType: "model-method",
        ownerRef: "test/model:run",
      },
      createdAt: "2026-01-15T10:00:00.000Z",
      size: 42,
      checksum: "abc123",
    };
    Deno.writeTextFileSync(
      join(dataDir, "metadata.yaml"),
      stringifyYaml(metadata as Record<string, unknown>),
    );

    const dataNameDir = join(
      dir,
      ".swamp",
      "data",
      "test",
      "model",
      "my-model-id",
      "lazy-data",
    );
    Deno.writeTextFileSync(join(dataNameDir, "latest"), "1");

    // Do NOT create a "raw" file — this is the key: lazy hydration skips raw

    const dbPath = join(dir, ".swamp", "data", "_catalog.db");
    const catalogObj = new CatalogStore(dbPath);
    const dataRepo = new FileSystemUnifiedDataRepository(
      dir,
      undefined,
      catalogObj,
    );
    const svc = new DataQueryService(catalogObj, dataRepo);

    const results = await svc.query("true") as DataRecord[];
    assertEquals(results.length, 1);
    assertEquals(results[0].name, "lazy-data");
    assertEquals(results[0].modelType, "test/model");
    assertEquals(results[0].version, 1);
    assertEquals(results[0].isLatest, true);
    assertEquals(results[0].tags.type, "resource");
    assertEquals(results[0].tags.modelName, "lazy-model");

    catalogObj.close();
  } finally {
    if (Deno.build.os === "windows") {
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(dir, { recursive: true });
    }
  }
});

Deno.test("DataQueryService: ns field is queryable for namespace filtering", () => {
  using t = setupTest();
  const { catalog, service } = t;
  catalog.upsert(makeRow({ namespace: "", model_name: "solo-model" }));
  catalog.upsert(
    makeRow({
      namespace: "infra",
      model_name: "infra-model",
      data_name: "infra-data",
      id: "uuid-infra",
    }),
  );
  catalog.upsert(
    makeRow({
      namespace: "security",
      model_name: "sec-model",
      data_name: "sec-data",
      id: "uuid-sec",
    }),
  );

  const infraResults = service.querySync(
    'ns == "infra"',
  ) as DataRecord[];
  assertEquals(infraResults.length, 1);
  assertEquals(infraResults[0].namespace, "infra");
  assertEquals(infraResults[0].modelName, "infra-model");

  const soloResults = service.querySync('ns == ""') as DataRecord[];
  assertEquals(soloResults.length, 1);
  assertEquals(soloResults[0].namespace, "");
  assertEquals(soloResults[0].modelName, "solo-model");

  const allResults = service.querySync(
    'modelName == "solo-model" || modelName == "infra-model" || modelName == "sec-model"',
  ) as DataRecord[];
  assertEquals(allResults.length, 3);

  const projected = service.querySync(
    'ns == "infra"',
    { select: "ns" },
  ) as string[];
  assertEquals(projected.length, 1);
  assertEquals(projected[0], "infra");

  catalog.close();
});

function setupForeignTest(
  fetcher: ForeignContentFetcher,
  namespace?: string,
  loadGuard?: ResourceLoadGuard,
): {
  catalog: CatalogStore;
  service: DataQueryService;
  dataRepo: FileSystemUnifiedDataRepository;
} & Disposable {
  const dir = Deno.makeTempDirSync({ prefix: "swamp-query-foreign-" });
  const catalog = new CatalogStore(
    join(dir, ".swamp", "data", "_catalog.db"),
  );
  catalog.markPopulated();
  const dataRepo = new FileSystemUnifiedDataRepository(
    dir,
    undefined,
    catalog,
    undefined,
    undefined,
    namespace === undefined ? undefined : createNamespace(namespace),
    undefined,
    undefined,
    fetcher,
    undefined,
    false,
    {},
    loadGuard,
  );
  return {
    catalog,
    service: new DataQueryService(catalog, dataRepo),
    dataRepo,
    ...cleanupOnDispose(catalog, dir),
  };
}

function jsonBytes(value: unknown): Uint8Array {
  return new TextEncoder().encode(JSON.stringify(value));
}

function foreignRow(overrides: Partial<CatalogRow> = {}): CatalogRow {
  return makeRow({
    namespace: "security",
    model_name: "scanner",
    data_name: "results",
    content_type: "application/json",
    ...overrides,
  });
}

Deno.test("DataQueryService: foreign content fetcher hydrates attributes for foreign rows", async () => {
  const fetchCalls: Array<{ namespace: string; relPath: string }> = [];
  using t = setupForeignTest((namespace, relPath) => {
    fetchCalls.push({ namespace, relPath });
    return Promise.resolve(jsonBytes({ severity: "high", count: 42 }));
  });
  const { catalog, service } = t;
  catalog.upsert(foreignRow());

  const results = await service.query(
    'modelName == "scanner"',
    { loadAttributes: true },
  ) as DataRecord[];

  assertEquals(results.length, 1);
  assertEquals(results[0].attributes.severity, "high");
  assertEquals(results[0].attributes.count, 42);
  assertEquals(fetchCalls.length, 1);
  assertEquals(fetchCalls[0].namespace, "security");

  catalog.close();
});

Deno.test("DataQueryService: foreign content fetcher caches results across queries", async () => {
  let fetchCount = 0;
  using t = setupForeignTest(() => {
    fetchCount++;
    return Promise.resolve(jsonBytes({ cached: true }));
  });
  const { catalog, service } = t;
  catalog.upsert(foreignRow());

  await service.query('ns == "security"', { loadAttributes: true });
  assertEquals(fetchCount, 1);

  await service.query('ns == "security"', { loadAttributes: true });
  assertEquals(fetchCount, 1);

  catalog.close();
});

Deno.test("DataQueryService: foreign content fetcher returns null gracefully", async () => {
  using t = setupForeignTest(() => Promise.resolve(null));
  const { catalog, service } = t;
  catalog.upsert(foreignRow());

  const results = await service.query(
    'modelName == "scanner"',
    { loadAttributes: true },
  ) as DataRecord[];

  assertEquals(results.length, 1);
  assertEquals(Object.keys(results[0].attributes).length, 0);

  catalog.close();
});

Deno.test("DataQueryService: foreign content fetcher does not fire for own namespace", async () => {
  let fetched = false;
  using t = setupForeignTest(() => {
    fetched = true;
    return Promise.resolve(null);
  });
  const { catalog, service } = t;

  catalog.upsert(makeRow({
    namespace: "",
    model_name: "local",
    data_name: "data",
    content_type: "application/json",
  }));

  await service.query(
    'modelName == "local"',
    { loadAttributes: true },
  );
  await service.getLatestRecord("local", "data", "");

  assertEquals(fetched, false);

  catalog.close();
});

Deno.test("getLatestRecord: hydrates a foreign row's attributes through the fetcher (swamp-club#3306)", async () => {
  const fetchCalls: Array<{ namespace: string; relPath: string }> = [];
  using t = setupForeignTest((namespace, relPath) => {
    fetchCalls.push({ namespace, relPath });
    return Promise.resolve(jsonBytes({ content: "security" }));
  });
  const { catalog, service } = t;
  const row = foreignRow();
  catalog.upsert(row);

  const record = await service.getLatestRecord(
    "scanner",
    "results",
    "security",
  );

  assertEquals(record?.namespace, "security");
  assertEquals(record?.attributes, { content: "security" });
  assertEquals(fetchCalls, [{
    namespace: "security",
    relPath:
      `data/${row.type_normalized}/${row.model_id}/results/${row.version}/raw`,
  }]);

  catalog.close();
});

Deno.test("getLatestRecord: a foreign row reads empty attributes when the repository has no fetcher", async () => {
  using t = setupTest();
  const { catalog, service } = t;
  catalog.upsert(foreignRow());

  const record = await service.getLatestRecord(
    "scanner",
    "results",
    "security",
  );

  assertEquals(record?.namespace, "security");
  assertEquals(record?.attributes, {});

  catalog.close();
});

Deno.test("DataQueryService: a select over a foreign row reads its fetched attributes (swamp-club#3306)", async () => {
  using t = setupForeignTest(() =>
    Promise.resolve(jsonBytes({ content: "security" }))
  );
  const { catalog, service } = t;
  catalog.upsert(foreignRow());

  assertEquals(
    await service.query('ns == "security"', { select: "attributes" }),
    [{ content: "security" }],
  );
  assertEquals(
    await service.query('ns == "security"', {
      select: "attributes.content",
    }),
    ["security"],
  );

  catalog.close();
});

Deno.test("DataQueryService: a foreign row the include filter rejects is never fetched", async () => {
  const fetched: string[] = [];
  using t = setupForeignTest((_namespace, relPath) => {
    fetched.push(relPath);
    return Promise.resolve(jsonBytes({ ok: true }));
  });
  const { catalog, service } = t;
  catalog.upsert(foreignRow({
    model_name: "visible",
    data_name: "shown",
    id: "uuid-shown",
  }));
  catalog.upsert(foreignRow({
    model_name: "secret",
    data_name: "hidden",
    id: "uuid-hidden",
  }));

  const results = await service.query('ns == "security"', {
    loadAttributes: true,
    include: (record) => Promise.resolve(record.modelName !== "secret"),
  }) as DataRecord[];

  assertEquals(results.map((r) => r.name), ["shown"]);
  assertEquals(fetched.length, 1);
  assertEquals(fetched[0].includes("/shown/"), true);

  catalog.close();
});

Deno.test("DataQueryService: a select that reads no attributes fetches no foreign content", async () => {
  let fetchCount = 0;
  using t = setupForeignTest(() => {
    fetchCount++;
    return Promise.resolve(jsonBytes({ content: "security" }));
  });
  const { catalog, service } = t;
  catalog.upsert(foreignRow());

  assertEquals(
    await service.query('ns == "security"', { select: "name" }),
    ["results"],
  );
  assertEquals(
    await service.query('ns == "security"', { select: "version" }),
    [1],
  );
  assertEquals(fetchCount, 0);

  catalog.close();
});

Deno.test("DataQueryService: a foreign row whose fields would leave its namespace's data tree is never fetched", async () => {
  const fetched: string[] = [];
  using t = setupForeignTest((_namespace, relPath) => {
    fetched.push(relPath);
    return Promise.resolve(jsonBytes({ leaked: true }));
  });
  const { catalog, service } = t;
  const escapes: Array<Partial<CatalogRow>> = [
    { data_name: "../../../infra/data/x" },
    { data_name: ".." },
    { data_name: "a/b" },
    { data_name: "a\\b" },
    { model_id: "../other-model" },
    { type_normalized: "test/../../infra" },
    { type_normalized: "/abs" },
  ];
  for (const [i, fields] of escapes.entries()) {
    catalog.upsert(foreignRow({
      model_name: `escape-${i}`,
      id: `uuid-escape-${i}`,
      ...fields,
    }));
  }
  // A multi-segment model type is an ordinary path and is still fetched.
  catalog.upsert(foreignRow({
    model_name: "ordinary",
    id: "uuid-ordinary",
    type_normalized: "command/shell",
  }));

  for (let i = 0; i < escapes.length; i++) {
    const [record] = await service.query(
      `ns == "security" && modelName == "escape-${i}"`,
    ) as DataRecord[];
    assertEquals(record.attributes, {}, JSON.stringify(escapes[i]));
  }
  assertEquals(fetched, []);

  const [ordinary] = await service.query(
    'ns == "security" && modelName == "ordinary"',
  ) as DataRecord[];
  assertEquals(ordinary.attributes, { leaked: true });
  assertEquals(fetched.length, 1);
  assertEquals(fetched[0].startsWith("data/command/shell/"), true);

  catalog.close();
});

Deno.test("DataQueryService: a query matching a foreign row whose names leave its data tree returns every row", async () => {
  using t = setupForeignTest(() => Promise.resolve(null), "infra");
  const { catalog, service } = t;
  const escapes: Array<Partial<CatalogRow>> = [
    { data_name: "../../../infra/data/x" },
    { data_name: ".." },
    { model_id: "../other-model" },
    { type_normalized: "test/../../infra" },
  ];
  for (const [i, fields] of escapes.entries()) {
    catalog.upsert(foreignRow({
      model_name: `escape-${i}`,
      id: `uuid-escape-${i}`,
      ...fields,
    }));
  }
  catalog.upsert(foreignRow({ model_name: "ordinary", id: "uuid-ordinary" }));

  const results = await service.query('modelName != ""') as DataRecord[];

  assertEquals(
    results.map((r) => r.modelName).sort(),
    ["escape-0", "escape-1", "escape-2", "escape-3", "ordinary"],
  );

  catalog.close();
});

Deno.test("DataQueryService: a failed foreign fetch is retried on the next read, a success is not", async () => {
  let calls = 0;
  using t = setupForeignTest(() => {
    calls++;
    if (calls === 1) return Promise.reject(new Error("remote unavailable"));
    if (calls === 2) return Promise.resolve(null);
    return Promise.resolve(jsonBytes({ ok: true }));
  });
  const { catalog, service } = t;
  catalog.upsert(foreignRow());
  const read = async () =>
    (await service.getLatestRecord("scanner", "results", "security"))
      ?.attributes;

  assertEquals(await read(), {}, "a thrown fetch leaves attributes empty");
  assertEquals(await read(), {}, "a missing body leaves attributes empty");
  assertEquals(await read(), { ok: true });
  assertEquals(await read(), { ok: true });
  assertEquals(calls, 3, "the fetched body is reused");

  catalog.close();
});

Deno.test("DataQueryService: the foreign content cache drops its oldest body past the cap", async () => {
  const fetched: string[] = [];
  using t = setupForeignTest((_namespace, relPath) => {
    fetched.push(relPath);
    return Promise.resolve(jsonBytes({ relPath }));
  });
  const { catalog, service } = t;
  const count = 257;
  const name = (i: number) => `item-${String(i).padStart(3, "0")}`;
  for (let i = 0; i < count; i++) {
    catalog.upsert(foreignRow({ data_name: name(i), id: `uuid-${i}` }));
  }
  const read = (i: number) =>
    service.getLatestRecord("scanner", name(i), "security");

  for (let i = 0; i < count; i++) await read(i);
  assertEquals(fetched.length, count);

  // The newest body is still held; the first one was dropped to make room.
  await read(count - 1);
  assertEquals(fetched.length, count);
  await read(0);
  assertEquals(fetched.length, count + 1);

  catalog.close();
});

function createOnDiskData(
  dir: string,
  typeNormalized: string,
  modelId: string,
  dataName: string,
  modelName: string,
  version = 1,
  stepName?: string,
): void {
  const versionDir = join(
    dir,
    ".swamp",
    "data",
    typeNormalized,
    modelId,
    dataName,
    String(version),
  );
  ensureDirSync(versionDir);
  Deno.writeTextFileSync(
    join(versionDir, "raw"),
    JSON.stringify({ value: `${modelName}/${dataName}` }),
  );
  Deno.writeTextFileSync(
    join(versionDir, "metadata.yaml"),
    stringifyYaml({
      name: dataName,
      id: "00000000-0000-1000-8000-000000000001",
      version,
      contentType: "application/json",
      lifetime: "infinite",
      garbageCollection: 5,
      streaming: false,
      tags: { type: "resource", specName: dataName, modelName },
      ownerDefinition: stepName === undefined
        ? { ownerType: "model-method", ownerRef: modelId }
        : { ownerType: "workflow-step", ownerRef: modelId, stepName },
      createdAt: "2026-01-01T00:00:00.000Z",
    }),
  );
  Deno.writeTextFileSync(
    join(dir, ".swamp", "data", typeNormalized, modelId, dataName, "latest"),
    String(version),
  );
}

Deno.test("getLatestRecord: check-first returns write-through row without backfill", async () => {
  const dir = Deno.makeTempDirSync({ prefix: "swamp-scoped-test-" });
  const dbPath = join(dir, ".swamp", "data", "_catalog.db");
  const catalog = new CatalogStore(dbPath);

  createOnDiskData(dir, "test-model", "model-001", "my-data", "ingest");
  catalog.upsertNewVersion(makeRow());

  const dataRepo = new FileSystemUnifiedDataRepository(dir, undefined, catalog);
  const service = new DataQueryService(catalog, dataRepo);

  const record = await service.getLatestRecord("ingest", "my-data");
  assertNotEquals(record, null);
  assertEquals(record!.name, "my-data");
  assertEquals(record!.modelName, "ingest");

  catalog.close();
  Deno.removeSync(dir, { recursive: true });
});

Deno.test("getLatestRecord: loads text content for non-JSON artifacts", async () => {
  const dir = Deno.makeTempDirSync({ prefix: "swamp-latest-text-test-" });
  const catalog = new CatalogStore(join(dir, ".swamp", "data", "_catalog.db"));

  createOnDiskData(dir, "test-model", "model-001", "my-data", "ingest");
  Deno.writeTextFileSync(
    join(
      dir,
      ".swamp",
      "data",
      "test-model",
      "model-001",
      "my-data",
      "1",
      "raw",
    ),
    "hello",
  );
  catalog.upsertNewVersion(makeRow({ content_type: "text/plain" }));

  const dataRepo = new FileSystemUnifiedDataRepository(dir, undefined, catalog);
  const service = new DataQueryService(catalog, dataRepo);

  const record = await service.getLatestRecord("ingest", "my-data");
  assertEquals(record!.content, "hello");

  catalog.close();
  Deno.removeSync(dir, { recursive: true });
});

Deno.test("getLatestRecord: stale row falls through to scoped backfill", async () => {
  const dir = Deno.makeTempDirSync({ prefix: "swamp-scoped-stale-test-" });
  const dbPath = join(dir, ".swamp", "data", "_catalog.db");
  const catalog = new CatalogStore(dbPath);

  catalog.upsertNewVersion(makeRow({
    type_normalized: "stale-type",
    model_id: "stale-model",
    data_name: "stale-data",
    model_name: "stale-model-name",
  }));

  const dataRepo = new FileSystemUnifiedDataRepository(dir, undefined, catalog);
  const service = new DataQueryService(catalog, dataRepo);

  const record = await service.getLatestRecord(
    "stale-model-name",
    "stale-data",
  );
  assertEquals(record, null);

  catalog.close();
  Deno.removeSync(dir, { recursive: true });
});

Deno.test("getLatestRecord: hydrates a lazily-synced row instead of treating it as stale", async () => {
  const dir = Deno.makeTempDirSync({ prefix: "swamp-latest-lazy-test-" });
  const catalog = new CatalogStore(join(dir, ".swamp", "data", "_catalog.db"));

  createOnDiskData(dir, "test-model", "model-001", "my-data", "ingest");
  const rawPath = join(
    dir,
    ".swamp",
    "data",
    "test-model",
    "model-001",
    "my-data",
    "1",
    "raw",
  );
  const remoteBytes = Deno.readFileSync(rawPath);
  Deno.removeSync(rawPath);
  catalog.upsertNewVersion(makeRow({ size: remoteBytes.length }));

  const hydrated: string[] = [];
  const dataRepo = new FileSystemUnifiedDataRepository(
    dir,
    undefined,
    catalog,
    undefined,
    async (absPath: string) => {
      hydrated.push(absPath);
      await Deno.writeFile(absPath, remoteBytes);
      return true;
    },
  );
  const service = new DataQueryService(catalog, dataRepo);

  const record = await service.getLatestRecord("ingest", "my-data");
  assertNotEquals(record, null);
  assertEquals(record!.attributes, { value: "ingest/my-data" });
  assertEquals(hydrated.length, 1);

  catalog.close();
  Deno.removeSync(dir, { recursive: true });
});

Deno.test("getLatestRecord: a row whose content is missing remotely is still stale", async () => {
  const dir = Deno.makeTempDirSync({ prefix: "swamp-latest-lazy-gone-" });
  const catalog = new CatalogStore(join(dir, ".swamp", "data", "_catalog.db"));

  createOnDiskData(dir, "test-model", "model-001", "my-data", "ingest");
  Deno.removeSync(
    join(
      dir,
      ".swamp",
      "data",
      "test-model",
      "model-001",
      "my-data",
      "1",
      "raw",
    ),
  );
  catalog.upsertNewVersion(makeRow());

  const dataRepo = new FileSystemUnifiedDataRepository(
    dir,
    undefined,
    catalog,
    undefined,
    () => Promise.resolve(false),
  );
  const service = new DataQueryService(catalog, dataRepo);

  assertEquals(await service.getLatestRecord("ingest", "my-data"), null);

  catalog.close();
  Deno.removeSync(dir, { recursive: true });
});

Deno.test("getLatestRecord: scoped backfill finds orphan data without full backfill", async () => {
  const dir = Deno.makeTempDirSync({ prefix: "swamp-scoped-orphan-test-" });
  const dbPath = join(dir, ".swamp", "data", "_catalog.db");
  const catalog = new CatalogStore(dbPath);

  createOnDiskData(
    dir,
    "type-a",
    "00000000-0000-4000-8000-000000000001",
    "result",
    "model-a",
  );
  createOnDiskData(
    dir,
    "type-b",
    "00000000-0000-4000-8000-000000000002",
    "result",
    "model-b",
  );
  createOnDiskData(
    dir,
    "type-orphan",
    "00000000-0000-4000-8000-000000000003",
    "orphan-output",
    "orphan-model",
  );

  const dataRepo = new FileSystemUnifiedDataRepository(dir, undefined, catalog);
  const service = new DataQueryService(catalog, dataRepo);

  const record = await service.getLatestRecord("orphan-model", "orphan-output");
  assertNotEquals(record, null);
  assertEquals(record!.name, "orphan-output");
  assertEquals(record!.modelName, "orphan-model");

  assertEquals(catalog.isPopulated(), false);

  catalog.close();
  Deno.removeSync(dir, { recursive: true });
});

Deno.test("getLatestRecord: query() still triggers full backfill independently", async () => {
  const dir = Deno.makeTempDirSync({ prefix: "swamp-scoped-query-test-" });
  const dbPath = join(dir, ".swamp", "data", "_catalog.db");
  const catalog = new CatalogStore(dbPath);

  createOnDiskData(
    dir,
    "type-a",
    "00000000-0000-4000-8000-000000000011",
    "result",
    "model-a",
  );
  createOnDiskData(
    dir,
    "type-b",
    "00000000-0000-4000-8000-000000000012",
    "output",
    "model-b",
  );

  const dataRepo = new FileSystemUnifiedDataRepository(dir, undefined, catalog);
  const service = new DataQueryService(catalog, dataRepo);

  const record = await service.getLatestRecord("model-a", "result");
  assertNotEquals(record, null);
  assertEquals(catalog.isPopulated(), false);

  const results = await service.query('modelName == "model-b"') as DataRecord[];
  assertEquals(results.length, 1);
  assertEquals(results[0].modelName, "model-b");
  assertEquals(catalog.isPopulated(), true);

  catalog.close();
  Deno.removeSync(dir, { recursive: true });
});

Deno.test("getLatestRecord: populated catalog returns null for missing data", async () => {
  using t = setupTest();
  const { catalog, service } = t;

  const record = await service.getLatestRecord("nonexistent", "missing");
  assertEquals(record, null);

  catalog.close();
});

Deno.test("getLatestRecord: namespace filtering works in scoped path", async () => {
  const dir = Deno.makeTempDirSync({ prefix: "swamp-scoped-ns-test-" });
  const dbPath = join(dir, ".swamp", "data", "_catalog.db");
  const catalog = new CatalogStore(dbPath);

  createOnDiskData(dir, "type-a", "model-aaa", "result", "model-a");
  catalog.upsertNewVersion(makeRow({
    namespace: "team-alpha",
    type_normalized: "type-a",
    model_id: "model-aaa",
    data_name: "result",
    model_name: "model-a",
  }));

  const dataRepo = new FileSystemUnifiedDataRepository(dir, undefined, catalog);
  const service = new DataQueryService(catalog, dataRepo);

  const found = await service.getLatestRecord(
    "model-a",
    "result",
    "team-alpha",
  );
  assertNotEquals(found, null);

  const notFound = await service.getLatestRecord(
    "model-a",
    "result",
    "team-beta",
  );
  assertEquals(notFound, null);

  catalog.close();
  Deno.removeSync(dir, { recursive: true });
});

Deno.test("getLatestRecord: exact data name skips specName ambiguity check (swamp-club#1838)", async () => {
  using t = setupTest();
  const { catalog, service } = t;

  catalog.upsert(
    makeRow({
      data_name: "hs",
      spec_name: "state",
      id: "00000000-0000-1000-8000-000000001838",
      tags: '{"type":"resource","specName":"state","modelName":"ingest"}',
    }),
  );
  catalog.upsert(
    makeRow({
      data_name: "learning",
      spec_name: "state",
      id: "00000000-0000-1000-8000-000000001839",
      tags: '{"type":"resource","specName":"state","modelName":"ingest"}',
    }),
  );

  // Calling with exact data name "hs" must NOT throw — the caller is
  // unambiguously requesting a specific data item, not a specName.
  const record = await service.getLatestRecord("ingest", "hs");
  assertNotEquals(record, null);
  assertEquals(record!.name, "hs");

  catalog.close();
});

Deno.test("getLatestRecord: dataName matching specName still throws on ambiguity", async () => {
  using t = setupTest();
  const { catalog, service } = t;

  catalog.upsert(
    makeRow({
      data_name: "state",
      spec_name: "state",
      id: "00000000-0000-1000-8000-000000001840",
      tags: '{"type":"resource","specName":"state","modelName":"ingest"}',
    }),
  );
  catalog.upsert(
    makeRow({
      data_name: "learning",
      spec_name: "state",
      id: "00000000-0000-1000-8000-000000001841",
      tags: '{"type":"resource","specName":"state","modelName":"ingest"}',
    }),
  );

  await assertRejects(
    () => service.getLatestRecord("ingest", "state"),
    Error,
    "Ambiguous data.latest() match",
  );

  catalog.close();
});

Deno.test("DataQueryService pushdown: isLatest pushdown returns same results as CEL-only", () => {
  using t = setupTest();
  const { catalog, service } = t;
  catalog.upsert(makeRow({ model_name: "a", is_latest: 1 }));
  catalog.upsert(
    makeRow({
      data_name: "old",
      model_name: "a",
      is_latest: 0,
      version: 1,
      id: "uuid-old",
    }),
  );
  catalog.upsert(
    makeRow({
      data_name: "other",
      model_name: "b",
      is_latest: 1,
      id: "uuid-b",
    }),
  );

  const results = service.querySync('modelName == "a"') as DataRecord[];
  assertEquals(results.length, 1);
  assertEquals(results[0].modelName, "a");
  assertEquals(results[0].isLatest, true);
  catalog.close();
});

Deno.test("DataQueryService pushdown: modelName equality narrows scan", () => {
  using t = setupTest();
  const { catalog, service } = t;
  for (let i = 0; i < 50; i++) {
    catalog.upsert(
      makeRow({
        data_name: `data-${i}`,
        model_name: i < 5 ? "target" : "other",
        id: `uuid-${i}`,
      }),
    );
  }

  const results = service.querySync(
    'modelName == "target"',
  ) as DataRecord[];
  assertEquals(results.length, 5);
  for (const r of results) {
    assertEquals(r.modelName, "target");
  }
  catalog.close();
});

Deno.test("DataQueryService pushdown: compound modelName + specName", () => {
  using t = setupTest();
  const { catalog, service } = t;
  catalog.upsert(makeRow({ model_name: "m1", spec_name: "result" }));
  catalog.upsert(
    makeRow({
      data_name: "d2",
      model_name: "m1",
      spec_name: "log",
      id: "uuid-2",
    }),
  );
  catalog.upsert(
    makeRow({
      data_name: "d3",
      model_name: "m2",
      spec_name: "result",
      id: "uuid-3",
    }),
  );

  const results = service.querySync(
    'modelName == "m1" && specName == "result"',
  ) as DataRecord[];
  assertEquals(results.length, 1);
  assertEquals(results[0].modelName, "m1");
  assertEquals(results[0].specName, "result");
  catalog.close();
});

Deno.test("DataQueryService pushdown: version opt-in skips isLatest pushdown", () => {
  using t = setupTest();
  const { catalog, service } = t;
  catalog.upsert(
    makeRow({ model_name: "a", version: 1, is_latest: 0, id: "uuid-v1" }),
  );
  catalog.upsert(
    makeRow({ model_name: "a", version: 2, is_latest: 1, id: "uuid-v2" }),
  );

  const all = service.querySync("version >= 0") as DataRecord[];
  assertEquals(all.length, 2);

  const latest = service.querySync("version == 2") as DataRecord[];
  assertEquals(latest.length, 1);
  assertEquals(latest[0].version, 2);
  catalog.close();
});

Deno.test("DataQueryService pushdown: OR predicate falls back to full scan", () => {
  using t = setupTest();
  const { catalog, service } = t;
  catalog.upsert(makeRow({ model_name: "a", id: "uuid-a" }));
  catalog.upsert(
    makeRow({ data_name: "d2", model_name: "b", id: "uuid-b" }),
  );
  catalog.upsert(
    makeRow({ data_name: "d3", model_name: "c", id: "uuid-c" }),
  );

  const results = service.querySync(
    'modelName == "a" || modelName == "b"',
  ) as DataRecord[];
  assertEquals(results.length, 2);
  const names = results.map((r) => r.modelName).sort();
  assertEquals(names, ["a", "b"]);
  catalog.close();
});

Deno.test("DataQueryService pushdown: limit interacts correctly with pushdown", () => {
  using t = setupTest();
  const { catalog, service } = t;
  for (let i = 0; i < 10; i++) {
    catalog.upsert(
      makeRow({
        data_name: `data-${i}`,
        model_name: "target",
        id: `uuid-${i}`,
      }),
    );
  }

  const results = service.querySync('modelName == "target"', {
    limit: 3,
  }) as DataRecord[];
  assertEquals(results.length, 3);
  catalog.close();
});

Deno.test("DataQueryService: content.field works as alias for attributes.field in predicate", () => {
  const dir = Deno.makeTempDirSync({ prefix: "swamp-query-content-alias-" });
  const dbPath = join(dir, ".swamp", "data", "_catalog.db");
  const catalog = new CatalogStore(dbPath);
  using _cleanup = cleanupOnDispose(catalog, dir);
  catalog.markPopulated();

  const dataDir = join(
    dir,
    ".swamp",
    "data",
    "test-model",
    "model-001",
    "my-data",
    "1",
  );
  ensureDirSync(dataDir);
  Deno.writeTextFileSync(
    join(dataDir, "raw"),
    JSON.stringify({ status: "ok", count: 7 }),
  );
  Deno.writeTextFileSync(
    join(dataDir, "metadata.yaml"),
    stringifyYaml({
      name: "my-data",
      id: "00000000-0000-1000-8000-000000000001",
      version: 1,
      contentType: "application/json",
      lifetime: "infinite",
      garbageCollection: 10,
      streaming: false,
      tags: { type: "resource", specName: "result", modelName: "ingest" },
      ownerDefinition: { ownerType: "model-method", ownerRef: "test" },
      createdAt: "2026-01-01T00:00:00.000Z",
    }),
  );
  Deno.writeTextFileSync(
    join(dir, ".swamp", "data", "test-model", "model-001", "my-data", "latest"),
    "1",
  );

  catalog.upsert(makeRow());

  const dataRepo = new FileSystemUnifiedDataRepository(dir, undefined, catalog);
  const service = new DataQueryService(catalog, dataRepo);

  const results = service.querySync(
    'content.status == "ok"',
  ) as DataRecord[];
  assertEquals(results.length, 1);
  assertEquals(results[0].attributes["status"], "ok");
  assertEquals(results[0].attributes["count"], 7);
  catalog.close();
});

Deno.test("DataQueryService: content.field works in --select projection", () => {
  const dir = Deno.makeTempDirSync({ prefix: "swamp-query-content-select-" });
  const dbPath = join(dir, ".swamp", "data", "_catalog.db");
  const catalog = new CatalogStore(dbPath);
  using _cleanup = cleanupOnDispose(catalog, dir);
  catalog.markPopulated();

  const dataDir = join(
    dir,
    ".swamp",
    "data",
    "test-model",
    "model-001",
    "my-data",
    "1",
  );
  ensureDirSync(dataDir);
  Deno.writeTextFileSync(
    join(dataDir, "raw"),
    JSON.stringify({ kernel: "6.1", arch: "x86_64" }),
  );
  Deno.writeTextFileSync(
    join(dataDir, "metadata.yaml"),
    stringifyYaml({
      name: "my-data",
      id: "00000000-0000-1000-8000-000000000001",
      version: 1,
      contentType: "application/json",
      lifetime: "infinite",
      garbageCollection: 10,
      streaming: false,
      tags: { type: "resource", specName: "result", modelName: "ingest" },
      ownerDefinition: { ownerType: "model-method", ownerRef: "test" },
      createdAt: "2026-01-01T00:00:00.000Z",
    }),
  );
  Deno.writeTextFileSync(
    join(dir, ".swamp", "data", "test-model", "model-001", "my-data", "latest"),
    "1",
  );

  catalog.upsert(makeRow());

  const dataRepo = new FileSystemUnifiedDataRepository(dir, undefined, catalog);
  const service = new DataQueryService(catalog, dataRepo);

  const projected = service.querySync(
    'modelName == "ingest"',
    { select: '{"k": content.kernel}' },
  ) as Record<string, unknown>[];
  assertEquals(projected.length, 1);
  assertEquals(projected[0], { k: "6.1" });
  catalog.close();
});

Deno.test("DataQueryService: content stays raw string for non-JSON records", () => {
  const dir = Deno.makeTempDirSync({ prefix: "swamp-query-content-text-" });
  const dbPath = join(dir, ".swamp", "data", "_catalog.db");
  const catalog = new CatalogStore(dbPath);
  using _cleanup = cleanupOnDispose(catalog, dir);
  catalog.markPopulated();

  const dataDir = join(
    dir,
    ".swamp",
    "data",
    "test-model",
    "model-001",
    "my-log",
    "1",
  );
  ensureDirSync(dataDir);
  Deno.writeTextFileSync(join(dataDir, "raw"), "hello world");
  Deno.writeTextFileSync(
    join(dataDir, "metadata.yaml"),
    stringifyYaml({
      name: "my-log",
      id: "00000000-0000-1000-8000-000000000002",
      version: 1,
      contentType: "text/plain",
      lifetime: "infinite",
      garbageCollection: 10,
      streaming: false,
      tags: { type: "file", specName: "log", modelName: "ingest" },
      ownerDefinition: { ownerType: "model-method", ownerRef: "test" },
      createdAt: "2026-01-01T00:00:00.000Z",
    }),
  );
  Deno.writeTextFileSync(
    join(dir, ".swamp", "data", "test-model", "model-001", "my-log", "latest"),
    "1",
  );

  catalog.upsert(makeRow({
    data_name: "my-log",
    id: "00000000-0000-1000-8000-000000000002",
    content_type: "text/plain",
    spec_name: "log",
    data_type: "file",
    streaming: 1,
  }));

  const dataRepo = new FileSystemUnifiedDataRepository(dir, undefined, catalog);
  const service = new DataQueryService(catalog, dataRepo);

  const results = service.querySync(
    'content == "hello world"',
  ) as DataRecord[];
  assertEquals(results.length, 1);
  assertEquals(results[0].content, "hello world");
  catalog.close();
});

// full backfill replaces catalog rows, so a model the disk walk misses loses
// them; scoped types with bare-integer data names must stay visible, even to a
// query that matches nothing

Deno.test("DataQueryService: a non-matching query preserves rows for models with numeric data names", async () => {
  const dir = Deno.makeTempDirSync({ prefix: "swamp-query-numeric-names-" });
  const dbPath = join(dir, ".swamp", "data", "_catalog.db");
  const catalog = new CatalogStore(dbPath);
  using _cleanup = cleanupOnDispose(catalog, dir);
  // Do NOT mark populated — the query must trigger a full backfill, which is
  // the destructive path.

  const numericNames = ["207333", "124364"];
  for (const [index, name] of numericNames.entries()) {
    const dataDir = join(
      dir,
      ".swamp",
      "data",
      "@scope",
      "shows",
      "model-001",
      name,
      "1",
    );
    ensureDirSync(dataDir);
    Deno.writeTextFileSync(
      join(dataDir, "raw"),
      JSON.stringify({ hello: "world" }),
    );
    Deno.writeTextFileSync(
      join(dataDir, "metadata.yaml"),
      stringifyYaml({
        name,
        id: `00000000-0000-1000-8000-00000000010${index}`,
        version: 1,
        contentType: "application/json",
        lifetime: "infinite",
        garbageCollection: 10,
        streaming: false,
        tags: { type: "resource", specName: "result", modelName: "shows" },
        ownerDefinition: { ownerType: "model-method", ownerRef: "test" },
        createdAt: "2026-01-01T00:00:00.000Z",
      }),
    );
    Deno.writeTextFileSync(
      join(
        dir,
        ".swamp",
        "data",
        "@scope",
        "shows",
        "model-001",
        name,
        "latest",
      ),
      "1",
    );
  }

  const dataRepo = new FileSystemUnifiedDataRepository(dir, undefined, catalog);
  const service = new DataQueryService(catalog, dataRepo);

  const results = await service.query(
    'name == "__nonexistent__"',
  ) as DataRecord[];
  assertEquals(results.length, 0);

  assertEquals(
    catalog.count(),
    numericNames.length,
    "backfill dropped rows for a model the predicate never mentioned",
  );

  catalog.close();
});

Deno.test("DataQueryService: skips stale catalog rows with missing backing files (swamp-club#1737)", () => {
  const dir = Deno.makeTempDirSync({ prefix: "swamp-query-stale-" });
  const dbPath = join(dir, ".swamp", "data", "_catalog.db");
  const catalog = new CatalogStore(dbPath);
  using _cleanup = cleanupOnDispose(catalog, dir);
  catalog.markPopulated();
  const dataRepo = new FileSystemUnifiedDataRepository(dir, undefined, catalog);
  const service = new DataQueryService(catalog, dataRepo, {
    filterStaleRows: true,
  });

  const staleRow = makeRow({
    model_name: "story-analyzer",
    data_name: "analysis",
    type_normalized: "test/stale-type",
    model_id: "stale-model-id",
    version: 27,
    is_latest: 1,
  });
  catalog.upsert(staleRow);

  const liveRow = makeRow({
    model_name: "story-analyzer",
    data_name: "analysis",
    type_normalized: "test/live-type",
    model_id: "live-model-id",
    version: 1,
    is_latest: 1,
    id: "00000000-0000-1000-8000-000000000002",
  });
  catalog.upsert(liveRow);

  const livePath = join(
    dir,
    ".swamp",
    "data",
    "test",
    "live-type",
    "live-model-id",
    "analysis",
    "1",
  );
  ensureDirSync(livePath);
  Deno.writeTextFileSync(
    join(livePath, "raw"),
    JSON.stringify({ result: "live data" }),
  );

  const results = service.querySync(
    'modelName == "story-analyzer"',
  ) as DataRecord[];

  assertEquals(
    results.length,
    1,
    "stale row with missing backing file must be skipped",
  );
  assertEquals(results[0].modelId, "live-model-id");
  assertEquals(results[0].version, 1);

  catalog.close();
});

Deno.test("DataQueryService: a stale-looking row the unreadable-content lookup reports fails the query and getLatestRecord; one it does not know reads as before (swamp-club#3617)", async () => {
  const dir = Deno.makeTempDirSync({ prefix: "swamp-query-unreadable-" });
  const catalog = new CatalogStore(join(dir, ".swamp", "data", "_catalog.db"));
  catalog.markPopulated();
  const unreadable = new UserError(
    "record unreadable",
    "datastore_v3_record_unreadable",
  );
  const asked: string[] = [];
  let answer: UserError | undefined = unreadable;
  const dataRepo = new FileSystemUnifiedDataRepository(
    dir,
    undefined,
    catalog,
    undefined,
    undefined,
    undefined,
    false,
    undefined,
    undefined,
    (absPath) => {
      asked.push(absPath);
      return Promise.resolve(answer);
    },
  );
  const service = new DataQueryService(catalog, dataRepo, {
    filterStaleRows: true,
  });
  catalog.upsert(makeRow({
    model_name: "lost-model",
    data_name: "state",
    type_normalized: "test/lost-type",
    model_id: "lost-model-id",
    version: 1,
    is_latest: 1,
  }));
  try {
    // A metadata predicate never reads the body, yet still fails loudly.
    const error = await assertRejects(() =>
      service.query('modelName == "lost-model"')
    );
    assertEquals(error, unreadable);
    assertEquals(
      await assertRejects(() => service.getLatestRecord("lost-model", "state")),
      unreadable,
    );

    answer = undefined;
    assertEquals(await service.query('modelName == "lost-model"'), []);
    assertEquals(
      (await service.getLatestRecord("lost-model", "state"))?.attributes,
      {},
    );
    assert(asked.length >= 4, "the lookup was asked each time");
  } finally {
    catalog.close();
    if (Deno.build.os === "windows") {
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(dir, { recursive: true });
    }
  }
});

Deno.test("DataQueryService: filterStaleRows disabled preserves rows with missing backing files (remote datastore)", () => {
  const dir = Deno.makeTempDirSync({ prefix: "swamp-query-no-stale-" });
  const dbPath = join(dir, ".swamp", "data", "_catalog.db");
  const catalog = new CatalogStore(dbPath);
  using _cleanup = cleanupOnDispose(catalog, dir);
  catalog.markPopulated();
  const dataRepo = new FileSystemUnifiedDataRepository(dir, undefined, catalog);
  const service = new DataQueryService(catalog, dataRepo, {
    filterStaleRows: false,
  });

  catalog.upsert(makeRow({
    model_name: "remote-model",
    data_name: "state-main",
    type_normalized: "test/remote-type",
    model_id: "remote-model-id",
    version: 1,
    is_latest: 1,
    id: "00000000-0000-1000-8000-000000000077",
  }));

  const results = service.querySync(
    'modelName == "remote-model"',
  ) as DataRecord[];

  assertEquals(
    results.length,
    1,
    "rows with missing backing files must be kept when filterStaleRows is disabled",
  );
  assertEquals(results[0].modelId, "remote-model-id");

  catalog.close();
});

Deno.test("DataQueryService: filterStaleRows skips foreign namespace rows (no local backing file expected)", () => {
  const dir = Deno.makeTempDirSync({ prefix: "swamp-query-foreign-stale-" });
  const dbPath = join(dir, ".swamp", "data", "_catalog.db");
  const catalog = new CatalogStore(dbPath);
  using _cleanup = cleanupOnDispose(catalog, dir);
  catalog.markPopulated();
  const dataRepo = new FileSystemUnifiedDataRepository(dir, undefined, catalog);
  const service = new DataQueryService(catalog, dataRepo, {
    filterStaleRows: true,
  });

  catalog.upsert(makeRow({
    namespace: "infra",
    model_name: "scanner",
    data_name: "results",
    type_normalized: "test/foreign",
    model_id: "foreign-model-id",
    version: 1,
    is_latest: 1,
    id: "00000000-0000-1000-8000-000000000099",
  }));

  // The repo's own namespace is "" (solo mode). The foreign row's namespace
  // ("infra") differs, so filterStaleRows must NOT stat-check it.
  const results = service.querySync(
    'modelName == "scanner"',
  ) as DataRecord[];

  assertEquals(
    results.length,
    1,
    "foreign namespace rows must not be filtered as stale",
  );
  assertEquals(results[0].namespace, "infra");
  assertEquals(results[0].modelId, "foreign-model-id");

  catalog.close();
});

function setupStaleRowsTest(entries: { name: string; live: boolean }[]): {
  service: DataQueryService;
  dataRepo: TracingDataRepository;
  cleanup: () => void;
} {
  const dir = Deno.makeTempDirSync({ prefix: "swamp-query-stale-limit-" });
  const catalog = new CatalogStore(join(dir, ".swamp", "data", "_catalog.db"));
  catalog.markPopulated();
  const dataRepo = new TracingDataRepository(dir, undefined, catalog);
  for (const entry of entries) {
    catalog.upsert(makeRow({ data_name: entry.name, id: crypto.randomUUID() }));
    if (!entry.live) continue;
    const path = dataRepo.getContentPath(
      ModelType.create("test-model"),
      "model-001",
      entry.name,
      1,
    );
    ensureDirSync(dirname(path));
    Deno.writeTextFileSync(path, JSON.stringify({ name: entry.name }));
  }
  return {
    service: new DataQueryService(catalog, dataRepo, { filterStaleRows: true }),
    dataRepo,
    cleanup: () => {
      catalog.close();
      Deno.removeSync(dir, { recursive: true });
    },
  };
}

async function queryNames(
  service: DataQueryService,
  limit: number,
): Promise<string[]> {
  const records = await service.query('modelName == "ingest"', {
    limit,
  }) as DataRecord[];
  return records.map((r) => r.name);
}

Deno.test("DataQueryService.query: a stale row does not shorten a limited page (swamp-club#2985)", async () => {
  const { service, cleanup } = setupStaleRowsTest([
    { name: "stale", live: false },
    { name: "a", live: true },
    { name: "b", live: true },
  ]);
  try {
    assertEquals(await queryNames(service, 2), ["a", "b"]);
    assertEquals(await queryNames(service, 1), ["a"]);
  } finally {
    cleanup();
  }
});

Deno.test("DataQueryService.query: a limited query over only stale rows returns nothing", async () => {
  const { service, cleanup } = setupStaleRowsTest([
    { name: "stale-1", live: false },
    { name: "stale-2", live: false },
    { name: "stale-3", live: false },
  ]);
  try {
    assertEquals(await queryNames(service, 2), []);
  } finally {
    cleanup();
  }
});

Deno.test("DataQueryService.query: more stale rows than one widened batch still fill the page", async () => {
  const { service, cleanup } = setupStaleRowsTest([
    ...Array.from({ length: 10 }, (_, i) => ({
      name: `stale-${i}`,
      live: false,
    })),
    { name: "a", live: true },
    { name: "b", live: true },
  ]);
  try {
    assertEquals(await queryNames(service, 1), ["a"]);
  } finally {
    cleanup();
  }
});

Deno.test("DataQueryService.query: a limited query without stale rows reads only the page's bodies", async () => {
  const { service, dataRepo, cleanup } = setupStaleRowsTest(
    ["a", "b", "c", "d", "e"].map((name) => ({ name, live: true })),
  );
  try {
    assertEquals(await queryNames(service, 2), ["a", "b"]);
    assertEquals([...dataRepo.reads.entries()], [["a", 1], ["b", 1]]);
  } finally {
    cleanup();
  }
});

Deno.test("DataQueryService.query: a limit of 0 returns nothing without include", async () => {
  // the match loop must check the limit before pushing a match, so a limit of 0
  // returns nothing
  const { service, cleanup } = setupStaleRowsTest([{ name: "a", live: true }]);
  try {
    assertEquals(await queryNames(service, 0), []);
  } finally {
    cleanup();
  }
});

function flags(rows: CatalogRow[]): string[] {
  return rows.map((r) => `${r.version}:${r.is_latest}:${r.is_step_latest}`);
}

Deno.test("computeLatestFlags: model-method write demotes all prior step outputs", () => {
  const rows: CatalogRow[] = [
    makeRow({ version: 1, step_name: "step-a" }),
    makeRow({ version: 2, step_name: "step-b" }),
    makeRow({ version: 3, step_name: "" }),
  ];
  computeLatestFlags(rows);

  assertEquals(flags(rows), ["1:0:0", "2:0:0", "3:1:1"]);
});

Deno.test("computeLatestFlags: different workflow steps keep independent step latests above watermark", () => {
  const rows: CatalogRow[] = [
    makeRow({ version: 1, step_name: "" }),
    makeRow({ version: 2, step_name: "step-a" }),
    makeRow({ version: 3, step_name: "step-b" }),
  ];
  computeLatestFlags(rows);

  // one is_latest per name; each step keeps its own latest
  assertEquals(flags(rows), ["1:0:0", "2:0:1", "3:1:1"]);
});

Deno.test("computeLatestFlags: rows below global watermark are demoted", () => {
  const rows: CatalogRow[] = [
    makeRow({ version: 1, step_name: "" }),
    makeRow({ version: 2, step_name: "step-a" }),
    makeRow({ version: 3, step_name: "" }),
    makeRow({ version: 4, step_name: "step-b" }),
  ];
  computeLatestFlags(rows);

  assertEquals(flags(rows), ["1:0:0", "2:0:0", "3:0:0", "4:1:1"]);
});

Deno.test("computeLatestFlags: no model-method rows means each step gets own step latest", () => {
  const rows: CatalogRow[] = [
    makeRow({ version: 1, step_name: "step-a" }),
    makeRow({ version: 2, step_name: "step-a" }),
    makeRow({ version: 3, step_name: "step-b" }),
  ];
  computeLatestFlags(rows);

  assertEquals(flags(rows), ["1:0:0", "2:0:1", "3:1:1"]);
});

Deno.test("computeLatestFlags: model-method as latest version demotes everything", () => {
  const rows: CatalogRow[] = [
    makeRow({ version: 1, step_name: "step-a" }),
    makeRow({ version: 2, step_name: "step-b" }),
    makeRow({ version: 3, step_name: "" }),
  ];
  computeLatestFlags(rows);

  const latestRows = rows.filter((r) => r.is_latest === 1);
  assertEquals(latestRows.length, 1);
  assertEquals(latestRows[0].version, 3);
  assertEquals(latestRows[0].step_name, "");
  assertEquals(rows.filter((r) => r.is_step_latest === 1).length, 1);
});

Deno.test("computeLatestFlags: different namespaces keep independent is_latest", () => {
  const rows: CatalogRow[] = [
    makeRow({ namespace: "local", version: 1 }),
    makeRow({ namespace: "foreign", version: 3 }),
  ];
  computeLatestFlags(rows);

  assertEquals(rows[0].is_latest, 1);
  assertEquals(rows[1].is_latest, 1);
});

Deno.test("computeLatestFlags: different type_normalized keep independent is_latest", () => {
  const rows: CatalogRow[] = [
    makeRow({ type_normalized: "model-a", version: 1 }),
    makeRow({ type_normalized: "model-b", version: 3 }),
  ];
  computeLatestFlags(rows);

  assertEquals(rows[0].is_latest, 1);
  assertEquals(rows[1].is_latest, 1);
});

class TracingDataRepository extends FileSystemUnifiedDataRepository {
  readonly reads = new Map<string, number>();
  readonly unreadable = new Set<string>();

  override getContentSync(
    type: ModelType,
    modelId: string,
    dataName: string,
    version?: number,
  ): Uint8Array | null {
    this.reads.set(dataName, (this.reads.get(dataName) ?? 0) + 1);
    if (this.unreadable.has(dataName)) {
      throw new Deno.errors.PermissionDenied(`cannot read ${dataName}`);
    }
    return super.getContentSync(type, modelId, dataName, version);
  }
}

function setupLazyTest(
  bodies: { name: string; specName: string; body: unknown }[],
): {
  catalog: CatalogStore;
  service: DataQueryService;
  dataRepo: TracingDataRepository;
  writeBody: (name: string, body: unknown) => void;
} & Disposable {
  const dir = Deno.makeTempDirSync({ prefix: "swamp-query-lazy-" });
  const catalog = new CatalogStore(join(dir, ".swamp", "data", "_catalog.db"));
  catalog.markPopulated();
  const dataRepo = new TracingDataRepository(dir, undefined, catalog);
  const writeBody = (name: string, body: unknown) => {
    const path = dataRepo.getContentPath(
      ModelType.create("test-model"),
      "model-001",
      name,
      1,
    );
    ensureDirSync(dirname(path));
    Deno.writeTextFileSync(path, JSON.stringify(body));
  };
  for (const { name, specName, body } of bodies) {
    writeBody(name, body);
    catalog.upsert(
      makeRow({
        data_name: name,
        id: crypto.randomUUID(),
        spec_name: specName,
      }),
    );
  }
  return {
    catalog,
    service: new DataQueryService(catalog, dataRepo),
    dataRepo,
    writeBody,
    ...cleanupOnDispose(catalog, dir),
  };
}

Deno.test("DataQueryService: metadata-rejected rows do not read bodies", () => {
  using t = setupLazyTest([
    { name: "report-a", specName: "report", body: { value: 10 } },
    { name: "report-b", specName: "report", body: { value: 20 } },
    { name: "question", specName: "question", body: { value: 1 } },
  ]);
  const { catalog, service, dataRepo } = t;
  dataRepo.unreadable.add("report-a");

  const results = service.querySync(
    'specName == "question" && attributes.value > 0',
  ) as DataRecord[];

  assertEquals(results.map((r) => r.name), ["question"]);
  assertEquals(results[0].attributes, { value: 1 });
  assertEquals(dataRepo.reads.get("report-a"), undefined);
  assertEquals(dataRepo.reads.get("report-b"), undefined);
  catalog.close();
});

Deno.test("DataQueryService: a lifecycle filter reads no body of a deleted row (swamp-club#3706)", () => {
  using t = setupLazyTest([
    { name: "live", specName: "server", body: { id: 1 } },
    { name: "gone", specName: "server", body: { id: 2, deletedAt: "now" } },
  ]);
  const { catalog, service, dataRepo } = t;
  const gone = [...catalog.iterate()].find((r) => r.data_name === "gone")!;
  catalog.upsert({ ...gone, lifecycle: "deleted" });
  dataRepo.unreadable.add("gone");

  const results = service.querySync(
    'specName == "server" && lifecycle == "active"',
  ) as DataRecord[];

  assertEquals(results.map((r) => r.name), ["live"]);
  assertEquals(dataRepo.reads.get("gone"), undefined);
  catalog.close();
});

Deno.test("DataQueryService: unreadable body of a matching row fails the query", () => {
  using t = setupLazyTest([
    { name: "question", specName: "question", body: { value: 1 } },
  ]);
  const { catalog, service, dataRepo } = t;
  dataRepo.unreadable.add("question");

  assertThrows(
    () => service.querySync('specName == "question" && attributes.value > 0'),
    Deno.errors.PermissionDenied,
  );
  catalog.close();
});

Deno.test("DataQueryService: CEL evaluation errors still skip the row", () => {
  using t = setupLazyTest([
    { name: "with-detail", specName: "result", body: { detail: { deep: 1 } } },
    { name: "without-detail", specName: "result", body: { value: 1 } },
  ]);
  const { catalog, service } = t;

  const results = service.querySync(
    "attributes.detail.deep > 0",
  ) as DataRecord[];

  assertEquals(results.map((r) => r.name), ["with-detail"]);
  catalog.close();
});

Deno.test("DataQueryService: read error absorbed by CEL resurfaces for a matched row", () => {
  using t = setupLazyTest([
    { name: "report-a", specName: "report", body: { value: 10 } },
  ]);
  const { catalog, service, dataRepo } = t;
  dataRepo.unreadable.add("report-a");

  assertThrows(
    () => service.querySync('attributes.value > 0 || specName == "report"'),
    Deno.errors.PermissionDenied,
  );
  catalog.close();
});

Deno.test("DataQueryService: projection and loadAttributes read matched rows only", () => {
  using t = setupLazyTest([
    { name: "report-a", specName: "report", body: { value: 10 } },
    { name: "question", specName: "question", body: { value: 1 } },
  ]);
  const { catalog, service, dataRepo } = t;
  dataRepo.unreadable.add("report-a");

  const projected = service.querySync('specName == "question"', {
    select: "attributes.value",
  });
  assertEquals(projected, [1]);

  const loaded = service.querySync('specName == "question"', {
    loadAttributes: true,
  }) as DataRecord[];
  assertEquals(loaded[0].attributes, { value: 1 });

  assertEquals(dataRepo.reads.get("report-a"), undefined);
  assertEquals(dataRepo.reads.get("question"), 2);
  catalog.close();
});

Deno.test("DataQueryService: successive queries see rewritten bodies", () => {
  using t = setupLazyTest([
    { name: "question", specName: "question", body: { value: 1 } },
  ]);
  const { catalog, service, writeBody } = t;

  assertEquals(service.querySync("attributes.value == 1").length, 1);

  writeBody("question", { value: 2 });

  assertEquals(service.querySync("attributes.value == 1").length, 0);
  const results = service.querySync("attributes.value == 2") as DataRecord[];
  assertEquals(results.length, 1);
  assertEquals(results[0].attributes, { value: 2 });
  catalog.close();
});

function expectedContentPath(dir: string, catalog: CatalogStore): string {
  return new FileSystemUnifiedDataRepository(dir, undefined, catalog)
    .getContentPath(
      ModelType.create("test-model"),
      "model-001",
      "my-data",
      1,
    );
}

Deno.test("DataQueryService: records carry an empty path by default", () => {
  using t = setupTest();
  const { catalog, service } = t;
  catalog.upsert(makeRow());

  const results = service.querySync('modelName == "ingest"') as DataRecord[];
  assertEquals(results.length, 1);
  assertEquals(results[0].path, "");
  catalog.close();
});

Deno.test("DataQueryService: includeContentPath sets the local content path", () => {
  using t = setupTest();
  const { catalog, service, dir } = t;
  catalog.upsert(makeRow());

  const results = service.querySync('modelName == "ingest"', {
    includeContentPath: true,
  }) as DataRecord[];
  assertEquals(results.length, 1);
  assertEquals(results[0].path, expectedContentPath(dir, catalog));
  catalog.close();
});

Deno.test("DataQueryService: a select projection of path is empty unless opted in", () => {
  using t = setupTest();
  const { catalog, service, dir } = t;
  catalog.upsert(makeRow());

  const hidden = service.querySync('modelName == "ingest"', {
    select: "path",
  }) as string[];
  assertEquals(hidden, [""]);

  const shown = service.querySync('modelName == "ingest"', {
    select: "path",
    includeContentPath: true,
  }) as string[];
  assertEquals(shown, [expectedContentPath(dir, catalog)]);
  catalog.close();
});

Deno.test("DataQueryService: getLatestRecord sets path only when requested", async () => {
  using t = setupTest();
  const { catalog, service, dir } = t;
  catalog.upsert(makeRow());

  const hidden = await service.getLatestRecord("ingest", "my-data");
  assertEquals(hidden?.path, "");

  const shown = await service.getLatestRecord("ingest", "my-data", undefined, {
    includeContentPath: true,
  });
  assertEquals(shown?.path, expectedContentPath(dir, catalog));
  catalog.close();
});

Deno.test("DataQueryService.latestDataNamesForSpec: returns data names newest first", () => {
  using t = setupTest();
  const { catalog, service } = t;
  const write = (name: string, createdAt: string, id: string) =>
    catalog.upsert(
      makeRow({
        data_name: name,
        spec_name: "summary",
        created_at: createdAt,
        id,
      }),
    );
  write("run-b", "2026-01-01T00:00:01.000Z", "data-uuid-b");
  write("run-c", "2026-01-01T00:00:03.000Z", "data-uuid-c");
  write("run-a", "2026-01-01T00:00:02.000Z", "data-uuid-a");
  catalog.upsert(makeRow({ data_name: "other", spec_name: "raw" }));

  assertEquals(service.latestDataNamesForSpec("ingest", "summary"), [
    "run-c",
    "run-a",
    "run-b",
  ]);
  catalog.close();
});

Deno.test("DataQueryService.latestDataNamesForSpec: scopes to the given namespace", () => {
  using t = setupTest();
  const { catalog, service } = t;
  catalog.upsert(makeRow({ data_name: "local", spec_name: "summary" }));
  catalog.upsert(
    makeRow({
      namespace: "infra",
      data_name: "remote",
      spec_name: "summary",
      id: "data-uuid-infra",
    }),
  );

  assertEquals(service.latestDataNamesForSpec("ingest", "summary", ""), [
    "local",
  ]);
  assertEquals(service.latestDataNamesForSpec("ingest", "summary", "infra"), [
    "remote",
  ]);
  catalog.close();
});

Deno.test("DataQueryService.latestDataNamesForSpec: returns no names for an unknown spec", () => {
  using t = setupTest();
  const { catalog, service } = t;
  catalog.upsert(makeRow({ spec_name: "result" }));

  assertEquals(service.latestDataNamesForSpec("ingest", "missing"), []);
  assertEquals(service.latestDataNamesForSpec("other-model", "result"), []);
  catalog.close();
});

Deno.test("DataQueryService: include drops records before select projects them", async () => {
  using t = setupTest();
  const { catalog, service } = t;
  catalog.upsert(makeRow({ content_type: "application/json" }));
  catalog.upsert(makeRow({
    content_type: "application/json",
    model_id: "model-002",
    model_name: "secret",
    data_name: "secret-data",
    id: "00000000-0000-1000-8000-000000000099",
  }));

  const seen: string[] = [];
  const results = await service.query("true", {
    select: "name",
    include: (record) => {
      seen.push(record.modelName);
      return Promise.resolve(record.modelName !== "secret");
    },
  }) as string[];

  assertEquals(results, ["my-data"]);
  assertEquals(seen.sort(), ["ingest", "secret"]);
  catalog.close();
});

Deno.test("DataQueryService: with include, the limit counts accepted records only", async () => {
  using t = setupTest();
  const { catalog, service } = t;
  catalog.upsert(makeRow({
    content_type: "application/json",
    model_id: "model-002",
    model_name: "secret",
    data_name: "a-secret",
    id: "00000000-0000-1000-8000-000000000098",
  }));
  catalog.upsert(makeRow({ content_type: "application/json" }));

  const results = await service.query("true", {
    select: "name",
    limit: 1,
    include: (record) => Promise.resolve(record.modelName !== "secret"),
  }) as string[];

  assertEquals(results, ["my-data"]);
  catalog.close();
});

Deno.test("DataQueryService: returns sensitive vault references unresolved", async () => {
  const dir = Deno.makeTempDirSync({ prefix: "swamp-query-sensitive-" });
  const dbPath = join(dir, ".swamp", "data", "_catalog.db");
  const catalog = new CatalogStore(dbPath);
  catalog.markPopulated();
  try {
    const ref = "${{ vault.get('my-vault', 'api-key') }}";
    const tags = {
      type: "resource",
      specName: "result",
      modelName: "ingest",
      "_swamp.sensitiveFields": JSON.stringify(["apiKey"]),
    };
    const dataDir = join(
      dir,
      ".swamp",
      "data",
      "test-model",
      "model-001",
      "my-data",
      "1",
    );
    ensureDirSync(dataDir);
    Deno.writeTextFileSync(
      join(dataDir, "raw"),
      JSON.stringify({ apiKey: ref }),
    );
    Deno.writeTextFileSync(
      join(dataDir, "metadata.yaml"),
      stringifyYaml({
        name: "my-data",
        id: "00000000-0000-1000-8000-000000000001",
        version: 1,
        contentType: "application/json",
        lifetime: "infinite",
        garbageCollection: 10,
        streaming: false,
        tags,
        ownerDefinition: { ownerType: "model-method", ownerRef: "test" },
        createdAt: "2026-01-01T00:00:00.000Z",
      }),
    );
    Deno.writeTextFileSync(
      join(
        dir,
        ".swamp",
        "data",
        "test-model",
        "model-001",
        "my-data",
        "latest",
      ),
      "1",
    );
    catalog.upsert(makeRow({ tags: JSON.stringify(tags) }));

    const dataRepo = new FileSystemUnifiedDataRepository(
      dir,
      undefined,
      catalog,
    );
    const service = new DataQueryService(catalog, dataRepo);

    // Resolution belongs to callers that record the value in the run's
    // RunSensitiveValues; the query service hands back what was stored.
    const results = await service.query('modelName == "ingest"', {
      loadAttributes: true,
    }) as DataRecord[];
    assertEquals(results.length, 1);
    assertEquals(results[0].attributes["apiKey"], ref);

    const latest = await service.getLatestRecord("ingest", "my-data");
    assertEquals(latest?.attributes["apiKey"], ref);
  } finally {
    catalog.close();
    if (Deno.build.os === "windows") {
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(dir, { recursive: true });
    }
  }
});

function seedControlPlane(catalog: CatalogStore): void {
  catalog.upsert(makeRow({
    type_normalized: "swamp/grant",
    model_id: "grant-001",
    model_name: "grant-abc",
    data_name: "grant-main",
    spec_name: "grant",
    id: "data-grant-001",
  }));
  catalog.upsert(makeRow({
    type_normalized: "swamp/server-token",
    model_id: "token-001",
    model_name: "tok",
    data_name: "token-main",
    spec_name: "token",
    id: "data-token-001",
    namespace: "other-repo",
  }));
  catalog.upsert(makeRow({ id: "data-user-001" }));
}

const EXCLUDED = ["swamp/grant", "swamp/server-token"];

Deno.test("DataQueryService: excludeModelTypes drops the types whatever the predicate says", () => {
  using t = setupTest();
  const { catalog, service } = t;
  seedControlPlane(catalog);

  const all = service.querySync("true", {
    excludeModelTypes: EXCLUDED,
  }) as DataRecord[];
  assertEquals(all.map((r) => r.modelName), ["ingest"]);

  const targeted = service.querySync(
    'modelType == "swamp/grant" || modelName == "tok"',
    { excludeModelTypes: EXCLUDED },
  ) as DataRecord[];
  assertEquals(targeted, []);

  assertEquals(
    (service.querySync('modelType == "swamp/grant"') as DataRecord[]).length,
    1,
  );
  catalog.close();
});

Deno.test("DataQueryService: excludeModelTypes applies before the limit and a projection", async () => {
  using t = setupTest();
  const { catalog, service } = t;
  seedControlPlane(catalog);

  const limited = await service.query("true", {
    limit: 1,
    excludeModelTypes: EXCLUDED,
  }) as DataRecord[];
  assertEquals(limited.map((r) => r.modelName), ["ingest"]);

  const projected = await service.query("true", {
    select: "modelName",
    excludeModelTypes: EXCLUDED,
  });
  assertEquals(projected, ["ingest"]);
  catalog.close();
});

Deno.test("DataQueryService: excludeModelTypes hides an excluded latest record and spec instance", async () => {
  using t = setupTest();
  const { catalog, service } = t;
  seedControlPlane(catalog);

  assertEquals(
    await service.getLatestRecord("grant-abc", "grant-main", undefined, {
      excludeModelTypes: EXCLUDED,
    }),
    null,
  );
  assertEquals(
    service.latestDataNamesForSpec("grant-abc", "grant", undefined, EXCLUDED),
    [],
  );
  assertEquals(
    service.latestDataNamesForSpec("grant-abc", "grant"),
    ["grant-main"],
  );
  catalog.close();
});

Deno.test("getLatestRecord: excludeModelTypes holds while a full backfill is in flight", async () => {
  const dir = Deno.makeTempDirSync({ prefix: "swamp-exclude-backfill-" });
  const catalog = new CatalogStore(join(dir, ".swamp", "data", "_catalog.db"));
  createOnDiskData(dir, "swamp/grant", "grant-001", "grant-main", "grant-abc");
  const dataRepo = new FileSystemUnifiedDataRepository(dir, undefined, catalog);
  const service = new DataQueryService(catalog, dataRepo);

  const filling = service.ensurePopulated();
  const record = await service.getLatestRecord(
    "grant-abc",
    "grant-main",
    undefined,
    { excludeModelTypes: EXCLUDED },
  );
  await filling;

  assertEquals(record, null);
  assertEquals(
    (await service.getLatestRecord("grant-abc", "grant-main"))?.modelType,
    "swamp/grant",
  );
  catalog.close();
  await Deno.remove(dir, { recursive: true }).catch(() => {});
});

Deno.test("getLatestRecord: an excluded newer row does not hide a same-named record of another type", async () => {
  using t = setupTest();
  const { catalog, service } = t;
  catalog.upsert(makeRow({
    model_name: "shared",
    data_name: "main",
    type_normalized: "test-model",
    id: "data-user-001",
  }));
  catalog.upsert(makeRow({
    model_name: "shared",
    data_name: "main",
    type_normalized: "swamp/grant",
    model_id: "grant-001",
    id: "data-grant-001",
  }));

  const record = await service.getLatestRecord("shared", "main", undefined, {
    excludeModelTypes: EXCLUDED,
  });
  assertEquals(record?.modelType, "test-model");
  catalog.close();
});

Deno.test("checkSpecNameAmbiguity: excluded rows are neither peers nor named", () => {
  using t = setupTest();
  const { catalog, service } = t;
  catalog.upsert(makeRow({
    model_name: "shared",
    data_name: "main",
    spec_name: "main",
    id: "data-user-001",
  }));
  catalog.upsert(makeRow({
    model_name: "shared",
    data_name: "grant-main",
    spec_name: "main",
    type_normalized: "swamp/grant",
    model_id: "grant-001",
    id: "data-grant-001",
  }));

  assertThrows(
    () => service.checkSpecNameAmbiguity("main", "shared"),
    UserError,
    "grant-main",
  );
  service.checkSpecNameAmbiguity("main", "shared", undefined, EXCLUDED);
  catalog.close();
});

// a model retyped in place keeps its id; its rows under the old type are the
// orphaned lineage data prune reclaims
function upsertRetypedRows(
  catalog: CatalogStore,
  oldTypeDataName: string,
  currentTypeDataNames: string[],
): void {
  catalog.upsert(makeRow({
    model_name: "m1",
    type_normalized: "user/alpha",
    model_id: "model-retyped",
    data_name: oldTypeDataName,
    spec_name: "foo",
    id: "data-alpha-001",
  }));
  currentTypeDataNames.forEach((dataName, i) =>
    catalog.upsert(makeRow({
      model_name: "m1",
      type_normalized: "user/beta",
      model_id: "model-retyped",
      data_name: dataName,
      spec_name: "foo",
      id: `data-beta-00${i}`,
    }))
  );
}

const RETYPED_TO_BETA = {
  modelType: ModelType.create("user/beta"),
  modelId: "model-retyped",
};

Deno.test("checkSpecNameAmbiguity: the old-type row of a retyped model with the same data name is not a peer", () => {
  using t = setupTest();
  const { catalog, service } = t;
  upsertRetypedRows(catalog, "foo", ["foo"]);

  service.checkSpecNameAmbiguity(
    "foo",
    "m1",
    undefined,
    [],
    RETYPED_TO_BETA,
  );
  catalog.close();
});

Deno.test("checkSpecNameAmbiguity: the old-type row of a retyped model under another data name is not a peer", () => {
  using t = setupTest();
  const { catalog, service } = t;
  upsertRetypedRows(catalog, "foo-x", ["foo"]);

  service.checkSpecNameAmbiguity(
    "foo",
    "m1",
    undefined,
    [],
    RETYPED_TO_BETA,
  );
  catalog.close();
});

Deno.test("checkSpecNameAmbiguity: distinct data names under the resolved type still throw, naming only them", () => {
  using t = setupTest();
  const { catalog, service } = t;
  upsertRetypedRows(catalog, "foo", ["foo", "foo-y"]);

  assertThrows(
    () =>
      service.checkSpecNameAmbiguity(
        "foo",
        "m1",
        undefined,
        [],
        RETYPED_TO_BETA,
      ),
    UserError,
    "the spec of 2 data items (foo, foo-y)",
  );
  catalog.close();
});

Deno.test("checkSpecNameAmbiguity: a different spelling of the resolved type keeps its rows as peers", () => {
  using t = setupTest();
  const { catalog, service } = t;
  upsertRetypedRows(catalog, "foo", ["foo", "foo-y"]);

  assertThrows(
    () =>
      service.checkSpecNameAmbiguity("foo", "m1", undefined, [], {
        modelType: ModelType.create("User::Beta"),
        modelId: "model-retyped",
      }),
    UserError,
    "the spec of 2 data items (foo, foo-y)",
  );
  catalog.close();
});

Deno.test("checkSpecNameAmbiguity: rows under another model id still count with a resolved identity", () => {
  using t = setupTest();
  const { catalog, service } = t;
  upsertRetypedRows(catalog, "foo", ["foo"]);
  catalog.upsert(makeRow({
    model_name: "m1",
    type_normalized: "user/alpha",
    model_id: "model-earlier",
    data_name: "foo",
    spec_name: "foo",
    id: "data-earlier-001",
  }));

  assertThrows(
    () =>
      service.checkSpecNameAmbiguity(
        "foo",
        "m1",
        undefined,
        [],
        RETYPED_TO_BETA,
      ),
    UserError,
    "the spec of 2 data items (foo, foo)",
  );
  catalog.close();
});

Deno.test("checkSpecNameAmbiguity: without a resolved identity the old-type row still counts", () => {
  using t = setupTest();
  const { catalog, service } = t;
  upsertRetypedRows(catalog, "foo", ["foo"]);

  assertThrows(
    () => service.checkSpecNameAmbiguity("foo", "m1"),
    UserError,
    "the spec of 2 data items (foo, foo)",
  );
  catalog.close();
});

function upsertSpecRows(
  catalog: CatalogStore,
  modelName: string,
  specName: string,
  dataNames: string[],
): void {
  dataNames.forEach((dataName, i) =>
    catalog.upsert(makeRow({
      model_name: modelName,
      data_name: dataName,
      spec_name: specName,
      id: `00000000-0000-1000-8000-00000000450${i}`,
    }))
  );
}

Deno.test("checkSpecNameAmbiguity: names the model and both fixes", () => {
  using t = setupTest();
  const { catalog, service } = t;
  upsertSpecRows(catalog, "grafana", "signals", [
    "signals",
    "pattern-watch-signals",
  ]);

  const error = assertThrows(
    () => service.checkSpecNameAmbiguity("signals", "grafana"),
    UserError,
  );
  assertEquals(
    error.message,
    'Ambiguous data.latest() match: "signals" is both a data name of ' +
      '"grafana" and the spec of 2 data items (pattern-watch-signals, ' +
      'signals). Read it with data.query(\'modelName == "grafana" && ' +
      'name == "signals"\')[0]. Renaming the data item lasts only if ' +
      'whatever writes "signals" stops writing that name.',
  );
});

Deno.test("checkSpecNameAmbiguity: the suggested query scopes to the namespace and escapes quotes", () => {
  using t = setupTest();
  const { catalog, service } = t;
  catalog.upsert(makeRow({
    namespace: "ops",
    model_name: 'gra"fana',
    data_name: "signals",
    spec_name: "signals",
    id: "00000000-0000-1000-8000-000000004510",
  }));
  catalog.upsert(makeRow({
    namespace: "ops",
    model_name: 'gra"fana',
    data_name: "other",
    spec_name: "signals",
    id: "00000000-0000-1000-8000-000000004511",
  }));

  assertThrows(
    () => service.checkSpecNameAmbiguity("signals", 'gra"fana', "ops"),
    UserError,
    `data.query('modelName == "gra\\"fana" && name == "signals" && ns == "ops"')[0]`,
  );
});

Deno.test("specNameClash: the sorted data names when an item is named after its shared spec", () => {
  using t = setupTest();
  const { catalog, service } = t;
  upsertSpecRows(catalog, "grafana", "signals", [
    "signals",
    "pattern-watch-signals",
  ]);

  assertEquals(service.specNameClash("signals", "grafana"), [
    "pattern-watch-signals",
    "signals",
  ]);
});

Deno.test("specNameClash: no clash when no item is named after the spec", () => {
  using t = setupTest();
  const { catalog, service } = t;
  upsertSpecRows(catalog, "fanout", "host", ["host-a", "host-b", "host-c"]);

  assertEquals(service.specNameClash("host", "fanout"), null);
});

Deno.test("specNameClash: no clash with a single item under the spec", () => {
  using t = setupTest();
  const { catalog, service } = t;
  upsertSpecRows(catalog, "grafana", "signals", ["signals"]);

  assertEquals(service.specNameClash("signals", "grafana"), null);
});

Deno.test("specNameClash: the old-type rows of a retyped model are not peers", () => {
  using t = setupTest();
  const { catalog, service } = t;
  upsertRetypedRows(catalog, "foo-x", ["foo"]);

  assertEquals(
    service.specNameClash("foo", "m1", undefined, [], RETYPED_TO_BETA),
    null,
  );
  assertEquals(service.specNameClash("foo", "m1"), ["foo", "foo-x"]);
});

Deno.test("specNameClash: an unpopulated catalog drops rows not on disk and does not backfill", () => {
  const dir = Deno.makeTempDirSync({ prefix: "swamp-query-test-" });
  const catalog = new CatalogStore(join(dir, ".swamp", "data", "_catalog.db"));
  using _cleanup = cleanupOnDispose(catalog, dir);
  const dataRepo = new FileSystemUnifiedDataRepository(dir, undefined, catalog);
  const service = new DataQueryService(catalog, dataRepo);
  upsertSpecRows(catalog, "grafana", "signals", [
    "signals",
    "pattern-watch-signals",
  ]);

  assertEquals(service.specNameClash("signals", "grafana"), null);
  assertEquals(catalog.isPopulated(), false);
});

type DeclaredKeys<T> = keyof {
  [K in keyof T as string extends K ? never : number extends K ? never : K]:
    T[K];
};

Deno.test("DataQueryService: every DataRecord field resolves to the row's value in a select", () => {
  // typed against DataRecord so a new field fails type checking until listed
  // here, and a field named like a cel-js constant fails the probe; namespace
  // is a CEL reserved word, probed via its ns alias
  const fields: Record<DeclaredKeys<DataRecord>, string> = {
    id: "id",
    name: "name",
    version: "version",
    isLatest: "isLatest",
    createdAt: "createdAt",
    namespace: "ns",
    attributes: "attributes",
    tags: "tags",
    modelName: "modelName",
    modelId: "modelId",
    modelType: "modelType",
    specName: "specName",
    dataType: "dataType",
    contentType: "contentType",
    lifetime: "lifetime",
    garbageCollection: "garbageCollection",
    lifecycle: "lifecycle",
    ownerType: "ownerType",
    streaming: "streaming",
    size: "size",
    content: "content",
    path: "path",
    ownerRef: "ownerRef",
    workflowRunId: "workflowRunId",
    workflowName: "workflowName",
    jobName: "jobName",
    stepName: "stepName",
    source: "source",
  };
  using t = setupTest();
  const { catalog, service } = t;
  catalog.upsert(makeRow());

  const [record] = service.querySync("true", {
    loadAttributes: true,
  }) as DataRecord[];
  for (const [field, identifier] of Object.entries(fields)) {
    const [projected] = service.querySync("true", { select: identifier });
    const expected = field === "content"
      ? record.attributes
      : record[field as keyof DataRecord];
    assertEquals(
      projected,
      expected,
      `${identifier} does not resolve to the row's ${field}`,
    );
  }
  catalog.close();
});

Deno.test("getLatestRecord: an unpopulated row behind the on-disk latest marker returns the marker's version", async () => {
  const dir = Deno.makeTempDirSync({ prefix: "swamp-latest-marker-test-" });
  const catalog = new CatalogStore(join(dir, ".swamp", "data", "_catalog.db"));
  try {
    // The catalog knows v1; another writer (a pull, or a repository sharing
    // the datastore) has since written v2 and moved the latest marker.
    createOnDiskData(dir, "test-model", "model-001", "my-data", "ingest", 1);
    catalog.upsertNewVersion(makeRow({ version: 1 }));
    createOnDiskData(dir, "test-model", "model-001", "my-data", "ingest", 2);
    catalog.invalidate();

    const dataRepo = new FileSystemUnifiedDataRepository(
      dir,
      undefined,
      catalog,
    );
    const service = new DataQueryService(catalog, dataRepo);

    const record = await service.getLatestRecord("ingest", "my-data");
    assertEquals(record?.version, 2);
    assertEquals(
      catalog.findLatestRow("ingest", "my-data")?.version,
      2,
      "the refreshed version becomes the catalog's latest row",
    );
  } finally {
    catalog.close();
    Deno.removeSync(dir, { recursive: true });
  }
});

Deno.test("getLatestRecord: an unpopulated row ahead of the on-disk latest marker whose version was deleted yields to the marker (swamp-club#2520)", async () => {
  const dir = Deno.makeTempDirSync({ prefix: "swamp-latest-marker-test-" });
  const catalog = new CatalogStore(join(dir, ".swamp", "data", "_catalog.db"));
  try {
    // The catalog knows v1-v3; another repository sharing the datastore has
    // since deleted v3, leaving the marker on v2.
    createOnDiskData(dir, "test-model", "model-001", "my-data", "ingest", 1);
    createOnDiskData(dir, "test-model", "model-001", "my-data", "ingest", 2);
    for (const version of [1, 2, 3]) {
      catalog.upsertNewVersion(makeRow({ version }));
    }
    catalog.invalidate();

    const dataRepo = new FileSystemUnifiedDataRepository(
      dir,
      undefined,
      catalog,
    );
    const service = new DataQueryService(catalog, dataRepo);

    const record = await service.getLatestRecord("ingest", "my-data");
    assertEquals(record?.version, 2);
    assertEquals(catalog.findLatestRow("ingest", "my-data")?.version, 2);
    assertEquals(
      [...catalog.iterate()].map((r) => r.version).sort(),
      [1, 2],
      "the deleted version's row is dropped",
    );
  } finally {
    catalog.close();
    Deno.removeSync(dir, { recursive: true });
  }
});

Deno.test("getLatestRecord: an unpopulated row ahead of a lagging on-disk latest marker stays latest (swamp-club#2520)", async () => {
  const dir = Deno.makeTempDirSync({ prefix: "swamp-latest-marker-test-" });
  const catalog = new CatalogStore(join(dir, ".swamp", "data", "_catalog.db"));
  try {
    // v2 still exists on disk, but the marker was left on v1 by an
    // out-of-order write from an older build.
    createOnDiskData(dir, "test-model", "model-001", "my-data", "ingest", 2);
    createOnDiskData(dir, "test-model", "model-001", "my-data", "ingest", 1);
    catalog.upsertNewVersion(makeRow({ version: 1 }));
    catalog.upsertNewVersion(makeRow({ version: 2 }));
    catalog.invalidate();

    const dataRepo = new FileSystemUnifiedDataRepository(
      dir,
      undefined,
      catalog,
    );
    const service = new DataQueryService(catalog, dataRepo);

    const record = await service.getLatestRecord("ingest", "my-data");
    assertEquals([record?.version, record?.isLatest], [2, true]);
    assertEquals(catalog.findLatestRow("ingest", "my-data")?.version, 2);
  } finally {
    catalog.close();
    Deno.removeSync(dir, { recursive: true });
  }
});

Deno.test("getLatestRecord: an unpromoted deferred version above the marker does not stop the refresh (swamp-club#2520)", async () => {
  const dir = Deno.makeTempDirSync({ prefix: "swamp-latest-marker-test-" });
  const catalog = new CatalogStore(join(dir, ".swamp", "data", "_catalog.db"));
  try {
    // The catalog knows v1 and an in-flight deferred v3; another writer has
    // since written v2 and moved the marker to it.
    createOnDiskData(dir, "test-model", "model-001", "my-data", "ingest", 1);
    createOnDiskData(dir, "test-model", "model-001", "my-data", "ingest", 3);
    createOnDiskData(dir, "test-model", "model-001", "my-data", "ingest", 2);
    catalog.upsertNewVersion(makeRow({ version: 1 }));
    catalog.upsert(makeRow({ version: 3, is_latest: 0 }));
    catalog.invalidate();

    const dataRepo = new FileSystemUnifiedDataRepository(
      dir,
      undefined,
      catalog,
    );
    const service = new DataQueryService(catalog, dataRepo);

    const record = await service.getLatestRecord("ingest", "my-data");
    assertEquals(record?.version, 2);
    assertEquals(catalog.findLatestRow("ingest", "my-data")?.version, 2);
  } finally {
    catalog.close();
    Deno.removeSync(dir, { recursive: true });
  }
});

Deno.test("getLatestRecord: dropping a step's latest that another repository deleted makes the step's previous version its step latest (swamp-club#2975)", async () => {
  const dir = Deno.makeTempDirSync({ prefix: "swamp-latest-marker-test-" });
  const catalog = new CatalogStore(join(dir, ".swamp", "data", "_catalog.db"));
  try {
    // The catalog knows v1 (s1), v2 (s2) and v3 (s1); another repository
    // sharing the datastore has since deleted v3, leaving the marker on v2.
    createOnDiskData(
      dir,
      "test-model",
      "model-001",
      "my-data",
      "ingest",
      1,
      "s1",
    );
    createOnDiskData(
      dir,
      "test-model",
      "model-001",
      "my-data",
      "ingest",
      2,
      "s2",
    );
    for (const [version, step] of [[1, "s1"], [2, "s2"], [3, "s1"]] as const) {
      catalog.upsertNewVersion(
        makeRow({ version, step_name: step, owner_type: "workflow-step" }),
      );
    }
    catalog.invalidate();

    const dataRepo = new FileSystemUnifiedDataRepository(
      dir,
      undefined,
      catalog,
    );
    const service = new DataQueryService(catalog, dataRepo);

    const record = await service.getLatestRecord("ingest", "my-data");
    assertEquals(record?.version, 2);
    assertEquals(
      [...catalog.iterate()]
        .sort((a, b) => a.version - b.version)
        .map((r) => `${r.version}:${r.is_latest}:${r.is_step_latest}`),
      ["1:0:1", "2:1:1"],
    );
  } finally {
    catalog.close();
    Deno.removeSync(dir, { recursive: true });
  }
});

Deno.test("getLatestRecord: a version that dropping a deleted row makes latest is not shadowed by a lagging marker (swamp-club#2975)", async () => {
  const dir = Deno.makeTempDirSync({ prefix: "swamp-latest-marker-test-" });
  const catalog = new CatalogStore(join(dir, ".swamp", "data", "_catalog.db"));
  try {
    // The catalog knows v1-v3 of one step, so v1 and v2 hold neither flag.
    // Another repository has deleted v3, and the marker lags on v1 while v2
    // is still on disk.
    createOnDiskData(
      dir,
      "test-model",
      "model-001",
      "my-data",
      "ingest",
      2,
      "s1",
    );
    createOnDiskData(
      dir,
      "test-model",
      "model-001",
      "my-data",
      "ingest",
      1,
      "s1",
    );
    for (const version of [1, 2, 3]) {
      catalog.upsertNewVersion(
        makeRow({ version, step_name: "s1", owner_type: "workflow-step" }),
      );
    }
    catalog.invalidate();

    const dataRepo = new FileSystemUnifiedDataRepository(
      dir,
      undefined,
      catalog,
    );
    const service = new DataQueryService(catalog, dataRepo);

    const record = await service.getLatestRecord("ingest", "my-data");
    assertEquals(record?.version, 2);
    assertEquals(catalog.findLatestRow("ingest", "my-data")?.version, 2);
  } finally {
    catalog.close();
    Deno.removeSync(dir, { recursive: true });
  }
});

Deno.test("getLatestRecord: the refresh keeps the pending row of an in-flight deferred write that has no metadata yet (swamp-club#2975)", async () => {
  const dir = Deno.makeTempDirSync({ prefix: "swamp-latest-marker-test-" });
  const catalog = new CatalogStore(join(dir, ".swamp", "data", "_catalog.db"));
  try {
    // The marker is on v1. Another repository deleted v3, and v2 is an
    // in-flight streamed deferred write whose metadata is not written yet.
    createOnDiskData(dir, "test-model", "model-001", "my-data", "ingest", 1);
    catalog.upsertNewVersion(makeRow({ version: 1 }));
    catalog.upsert(
      makeRow({ version: 2, is_latest: 0, is_pending: 1, pending_pid: 4242 }),
    );
    catalog.upsertNewVersion(makeRow({ version: 3 }));
    catalog.invalidate();

    const dataRepo = new FileSystemUnifiedDataRepository(
      dir,
      undefined,
      catalog,
    );
    const service = new DataQueryService(catalog, dataRepo);

    const record = await service.getLatestRecord("ingest", "my-data");
    assertEquals(record?.version, 1);
    assertEquals(
      [...catalog.iterate()]
        .sort((a, b) => a.version - b.version)
        .map((r) => `${r.version}:${r.is_latest}:${r.is_pending}`),
      ["1:1:0", "2:0:1"],
    );
  } finally {
    catalog.close();
    Deno.removeSync(dir, { recursive: true });
  }
});

Deno.test("DataQueryService: a backfill leaves an in-flight deferred write unpromoted, and rolling it back keeps every step's latest (swamp-club#2975)", async () => {
  const dir = Deno.makeTempDirSync({ prefix: "swamp-backfill-rollback-" });
  const catalog = new CatalogStore(join(dir, ".swamp", "data", "_catalog.db"));
  try {
    const dataRepo = new FileSystemUnifiedDataRepository(
      dir,
      undefined,
      catalog,
    );
    const service = new DataQueryService(catalog, dataRepo);
    const type = ModelType.create("test/model");
    const data = (stepName: string) =>
      Data.create({
        name: "out",
        contentType: "text/plain",
        lifetime: "infinite",
        garbageCollection: 100,
        tags: { type: "resource", modelName: "writer" },
        ownerDefinition: {
          ownerType: "workflow-step",
          ownerRef: "test/model:run",
          stepName,
        },
      });
    const bytes = new TextEncoder().encode("x");
    await dataRepo.save(type, "m1", data("s1"), bytes);
    await dataRepo.save(type, "m1", data("s2"), bytes);
    const inFlight = await dataRepo.saveDeferred(type, "m1", data("s1"), bytes);

    // A backfill walks the disk, which already holds the in-flight v3, but
    // the catalog holds v3 as pending, so the backfill leaves it unpromoted.
    catalog.invalidate();
    await service.ensurePopulated();
    const flags = () =>
      [...catalog.iterate()]
        .sort((a, b) => a.version - b.version)
        .map((r) => `${r.version}:${r.is_latest}:${r.is_step_latest}`);
    assertEquals(flags(), ["1:0:1", "2:1:1", "3:0:0"]);
    assertEquals(
      [...catalog.iterate()].find((r) => r.version === 3)?.is_pending,
      1,
    );

    await dataRepo.rollbackVersions([inFlight]);

    assertEquals(flags(), ["1:0:1", "2:1:1"]);
  } finally {
    catalog.close();
    Deno.removeSync(dir, { recursive: true });
  }
});

Deno.test("getLatestRecord: a row from another namespace is never refreshed from this repository's layout", async () => {
  const dir = Deno.makeTempDirSync({ prefix: "swamp-latest-foreign-test-" });
  const catalog = new CatalogStore(join(dir, ".swamp", "data", "_catalog.db"));
  try {
    createOnDiskData(dir, "test-model", "model-001", "my-data", "ingest", 1);
    createOnDiskData(dir, "test-model", "model-001", "my-data", "ingest", 2);
    catalog.upsertNewVersion(makeRow({ namespace: "infra", version: 1 }));

    const dataRepo = new FileSystemUnifiedDataRepository(
      dir,
      undefined,
      catalog,
    );
    const service = new DataQueryService(catalog, dataRepo);

    const record = await service.getLatestRecord("ingest", "my-data", "infra");
    assertEquals(record?.version, 1);
    assertEquals(record?.namespace, "infra");
    assertEquals(
      catalog.findLatestRow("ingest", "my-data", "")?.version,
      undefined,
    );
  } finally {
    catalog.close();
    Deno.removeSync(dir, { recursive: true });
  }
});

Deno.test("DataQueryService: a backfill that started before an invalidate does not mark the catalog populated", async () => {
  const dir = Deno.makeTempDirSync({ prefix: "swamp-backfill-race-test-" });
  const catalog = new CatalogStore(join(dir, ".swamp", "data", "_catalog.db"));
  try {
    createOnDiskData(dir, "test-model", "model-001", "my-data", "ingest");
    const dataRepo = new FileSystemUnifiedDataRepository(
      dir,
      undefined,
      catalog,
    );
    const service = new DataQueryService(catalog, dataRepo);

    // ensurePopulated reads the generation synchronously, then walks the disk
    // asynchronously; the invalidate lands in between.
    const backfill = service.ensurePopulated();
    catalog.invalidate();
    await backfill;
    assertEquals(catalog.isPopulated(), false);

    await service.ensurePopulated();
    assertEquals(catalog.isPopulated(), true);
  } finally {
    catalog.close();
    Deno.removeSync(dir, { recursive: true });
  }
});

function setupLatestRunTest() {
  const ctx = setupTest();
  ctx.catalog.upsert(makeRow({
    id: "00000000-0000-1000-8000-0000000000a1",
    model_id: "model-new",
    data_name: "out",
    workflow_run_id: "run-new",
    workflow_name: "deploy",
    job_name: "main",
    step_name: "build",
  }));
  ctx.catalog.upsert(makeRow({
    id: "00000000-0000-1000-8000-0000000000a2",
    model_id: "model-old",
    data_name: "out",
    workflow_run_id: "run-old",
    workflow_name: "deploy",
    job_name: "main",
    step_name: "build",
  }));
  ctx.catalog.upsert(makeRow({
    id: "00000000-0000-1000-8000-0000000000a3",
    model_id: "model-direct",
    data_name: "out",
  }));
  return ctx;
}

function resolverOf(runs: Record<string, string | null>) {
  const calls: string[] = [];
  const resolve = (workflow: string): Promise<string | null> => {
    calls.push(workflow);
    if (!(workflow in runs)) {
      return Promise.reject(new UserError(`Workflow not found: ${workflow}`));
    }
    return Promise.resolve(runs[workflow]);
  };
  return { calls, resolve };
}

function runIds(results: unknown[]): string[] {
  return (results as DataRecord[]).map((r) => r.workflowRunId).sort();
}

Deno.test("DataQueryService.query: latestRun selects the resolved run, without include", async () => {
  using t = setupLatestRunTest();
  const { catalog, service } = t;
  const resolver = resolverOf({ deploy: "run-new" });
  const results = await service.query(
    'workflowRunId == latestRun("deploy") && name == "out"',
    { latestRunResolver: resolver.resolve },
  );
  assertEquals(runIds(results), ["run-new"]);
  assertEquals(resolver.calls, ["deploy"]);
  catalog.close();
});

Deno.test("DataQueryService.query: latestRun is resolved once across include batches", async () => {
  using t = setupLatestRunTest();
  const { catalog, service } = t;
  for (let i = 0; i < 5; i++) {
    catalog.upsert(makeRow({
      id: `00000000-0000-1000-8000-0000000000b${i}`,
      model_id: `model-extra-${i}`,
      data_name: i === 4 ? "target" : "out",
      workflow_run_id: "run-new",
    }));
  }
  const resolver = resolverOf({ deploy: "run-new" });
  let included = 0;
  // Only the last matching row is accepted, so the first batch of four
  // matches holds none and the batch has to grow.
  const results = await service.query(
    'workflowRunId == latestRun("deploy")',
    {
      limit: 1,
      include: (record) => {
        included++;
        return Promise.resolve(record.name === "target");
      },
      latestRunResolver: resolver.resolve,
    },
  ) as DataRecord[];
  assertEquals(results.map((r) => r.name), ["target"]);
  assert(included > 4, `expected more than one batch, saw ${included}`);
  assertEquals(resolver.calls, ["deploy"]);
  catalog.close();
});

Deno.test("DataQueryService.query: a workflow with no runs matches nothing with ==, inside an OR too, and everything with !=", async () => {
  using t = setupLatestRunTest();
  const { catalog, service } = t;
  const latestRunResolver = resolverOf({ deploy: null }).resolve;
  assertEquals(
    await service.query('workflowRunId == latestRun("deploy")', {
      latestRunResolver,
    }),
    [],
  );
  assertEquals(
    await service.query(
      'workflowRunId == latestRun("deploy") || name == "none"',
      { latestRunResolver },
    ),
    [],
  );
  assertEquals(
    runIds(
      await service.query('workflowRunId != latestRun("deploy")', {
        latestRunResolver,
      }),
    ),
    ["", "run-new", "run-old"],
  );
  catalog.close();
});

Deno.test("DataQueryService.query: latestRun without a resolver is a UserError, raised before backfill", async () => {
  const dir = Deno.makeTempDirSync({ prefix: "swamp-query-test-" });
  const catalog = new CatalogStore(join(dir, ".swamp", "data", "_catalog.db"));
  using _cleanup = cleanupOnDispose(catalog, dir);
  const dataRepo = new FileSystemUnifiedDataRepository(dir, undefined, catalog);
  const service = new DataQueryService(catalog, dataRepo);
  await assertRejects(
    () => service.query('workflowRunId == latestRun("deploy")'),
    UserError,
    "latestRun() is only available in swamp data query",
  );
  assertEquals(catalog.isPopulated(), false);
  catalog.close();
});

Deno.test("DataQueryService.querySync: latestRun is a UserError, not an empty result", () => {
  using t = setupLatestRunTest();
  const { catalog, service } = t;
  assertThrows(
    () => service.querySync('workflowRunId == latestRun("deploy")'),
    UserError,
    "latestRun() is only available in swamp data query; here, compare " +
      'workflowRunId with the run id as a string, e.g. workflowRunId == "<run-id>"',
  );
  catalog.close();
});

Deno.test("DataQueryService.query: latestRun may be called in select alone", async () => {
  using t = setupLatestRunTest();
  const { catalog, service } = t;
  const resolver = resolverOf({ deploy: "run-new" });
  const results = await service.query('workflowRunId == "run-old"', {
    select: 'latestRun("deploy")',
    latestRunResolver: resolver.resolve,
  });
  assertEquals(results, ["run-new"]);
  catalog.close();
});

Deno.test("DataQueryService.query: concurrent queries keep their own latest runs", async () => {
  using t = setupLatestRunTest();
  const { catalog, service } = t;
  const predicate = 'workflowRunId == latestRun("deploy")';
  const [newer, older] = await Promise.all([
    service.query(predicate, {
      latestRunResolver: async () => {
        await Promise.resolve();
        return "run-new";
      },
    }),
    service.query(predicate, {
      latestRunResolver: () => Promise.resolve("run-old"),
    }),
  ]);
  assertEquals(runIds(newer), ["run-new"]);
  assertEquals(runIds(older), ["run-old"]);
  catalog.close();
});

Deno.test("DataQueryService.query: the resolver's error for an unknown workflow propagates", async () => {
  using t = setupLatestRunTest();
  const { catalog, service } = t;
  await assertRejects(
    () =>
      service.query('workflowRunId == latestRun("nope")', {
        latestRunResolver: resolverOf({}).resolve,
      }),
    UserError,
    "Workflow not found: nope",
  );
  catalog.close();
});

// a lazy-hydration datastore syncs metadata only, so a matched row's raw file
// may be absent; query() must download it, as data get does

interface RemoteBody {
  name: string;
  specName?: string;
  body: unknown;
  bytes?: Uint8Array;
  contentType?: string;
  local?: boolean;
  remoteMissing?: boolean;
  /**
   * bytes left in the cache instead of the body, as a metadata-only pull leaves
   * after another host appended to the version
   */
  staleLocal?: Uint8Array;
  remoteBytes?: Uint8Array;
  namespace?: string;
}

function setupHydrationTest(bodies: RemoteBody[]): {
  service: DataQueryService;
  hydrated: string[];
  dataRepo: TracingDataRepository;
  cleanup: () => void;
} {
  const dir = Deno.makeTempDirSync({ prefix: "swamp-query-hydrate-lazy-" });
  const catalog = new CatalogStore(join(dir, ".swamp", "data", "_catalog.db"));
  catalog.markPopulated();
  const remote = new Map<string, Uint8Array>();
  const hydrated: string[] = [];
  const names = new Map<string, string>();
  const dataRepo = new TracingDataRepository(
    dir,
    undefined,
    catalog,
    undefined,
    async (absPath: string) => {
      hydrated.push(names.get(absPath) ?? absPath);
      const bytes = remote.get(absPath);
      if (!bytes) return false;
      await Deno.writeFile(absPath, bytes);
      return true;
    },
  );
  for (const entry of bodies) {
    const path = dataRepo.getContentPath(
      ModelType.create("test-model"),
      "model-001",
      entry.name,
      1,
    );
    names.set(path, entry.name);
    const bytes = entry.bytes ??
      new TextEncoder().encode(JSON.stringify(entry.body));
    if (!entry.remoteMissing) remote.set(path, entry.remoteBytes ?? bytes);
    ensureDirSync(dirname(path));
    if (entry.local) Deno.writeFileSync(path, bytes);
    if (entry.staleLocal) Deno.writeFileSync(path, entry.staleLocal);
    catalog.upsert(
      makeRow({
        data_name: entry.name,
        id: crypto.randomUUID(),
        spec_name: entry.specName ?? "result",
        namespace: entry.namespace ?? "",
        content_type: entry.contentType ?? "application/json",
        size: bytes.length,
      }),
    );
  }
  return {
    service: new DataQueryService(catalog, dataRepo),
    hydrated,
    dataRepo,
    cleanup: () => {
      catalog.close();
      Deno.removeSync(dir, { recursive: true });
    },
  };
}

Deno.test("DataQueryService.query: select content downloads a lazily-synced body", async () => {
  const { service, hydrated, cleanup } = setupHydrationTest([
    { name: "a", body: { value: 1 } },
  ]);
  try {
    const results = await service.query(
      'modelName == "ingest" && name == "a"',
      { select: "content" },
    );
    assertEquals(results, [{ value: 1 }]);
    assertEquals(hydrated, ["a"]);
  } finally {
    cleanup();
  }
});

Deno.test("DataQueryService.query: select content downloads a lazily-synced binary or text body", async () => {
  // projected content is read after include; the read still downloads a body a
  // lazy pull skipped, as data get does
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
  const { service, hydrated, cleanup } = setupHydrationTest([
    { name: "logo", body: null, bytes: png, contentType: "image/png" },
    {
      name: "notes",
      body: null,
      bytes: new TextEncoder().encode("hello"),
      contentType: "text/plain",
    },
  ]);
  try {
    const results = await service.query('modelName == "ingest"', {
      select: '{"content": content, "contentEncoding": contentEncoding}',
    });
    assertEquals(results, [
      { content: png.toBase64(), contentEncoding: "base64" },
      { content: "hello", contentEncoding: "utf-8" },
    ]);
    assertEquals(hydrated.sort(), ["logo", "notes"]);
  } finally {
    cleanup();
  }
});

Deno.test("DataQueryService.query: select content never downloads a body include rejects", async () => {
  const { service, hydrated, cleanup } = setupHydrationTest([
    {
      name: "logo",
      body: null,
      bytes: new Uint8Array([0x89, 0x50]),
      contentType: "image/png",
    },
    {
      name: "notes",
      body: null,
      bytes: new TextEncoder().encode("hello"),
      contentType: "text/plain",
    },
  ]);
  try {
    const results = await service.query('modelName == "ingest"', {
      select: "content",
      include: (record) => Promise.resolve(record.name === "notes"),
    });
    assertEquals(results, ["hello"]);
    assertEquals(hydrated, ["notes"]);
  } finally {
    cleanup();
  }
});

Deno.test("DataQueryService.query: select content hands back the parsed JSON itself, not a rebuilt copy", async () => {
  const { service, cleanup } = setupHydrationTest([
    { name: "a", body: { rows: [{ id: 1 }, { id: 2 }], meta: { n: 3 } } },
  ]);
  try {
    const [content] = await service.query('modelName == "ingest"', {
      select: "content",
    }) as Record<string, unknown>[];
    assertEquals(content, { rows: [{ id: 1 }, { id: 2 }], meta: { n: 3 } });
    // a rebuilt copy has no prototype; the parsed object keeps its own
    assertEquals(Object.getPrototypeOf(content), Object.prototype);
    assertEquals(
      Object.getPrototypeOf(content.meta as Record<string, unknown>),
      Object.prototype,
    );
  } finally {
    cleanup();
  }
});

Deno.test("DataQueryService.query: an attribute predicate matches a lazily-synced row", async () => {
  const { service, cleanup } = setupHydrationTest([
    { name: "a", body: { value: 1 } },
    { name: "b", body: { value: 2 } },
  ]);
  try {
    const results = await service.query(
      "attributes.value == 2",
    ) as DataRecord[];
    assertEquals(results.map((r) => r.name), ["b"]);
    assertEquals(results[0].attributes, { value: 2 });
  } finally {
    cleanup();
  }
});

Deno.test("DataQueryService.query: default results carry downloaded attributes", async () => {
  const { service, cleanup } = setupHydrationTest([
    { name: "a", body: { value: 1 } },
  ]);
  try {
    const results = await service.query('name == "a"') as DataRecord[];
    assertEquals(results.length, 1);
    assertEquals(results[0].attributes, { value: 1 });
  } finally {
    cleanup();
  }
});

Deno.test("DataQueryService.query: rows rejected by a metadata term are never downloaded", async () => {
  const { service, hydrated, cleanup } = setupHydrationTest([
    { name: "report-a", specName: "report", body: { value: 10 } },
    { name: "question", specName: "question", body: { value: 1 } },
  ]);
  try {
    const results = await service.query(
      'specName == "question" && attributes.value > 0',
    ) as DataRecord[];
    assertEquals(results.map((r) => r.name), ["question"]);
    assertEquals(hydrated, ["question"]);
  } finally {
    cleanup();
  }
});

Deno.test("DataQueryService.query: a metadata-only select downloads nothing", async () => {
  const { service, hydrated, cleanup } = setupHydrationTest([
    { name: "a", body: { value: 1 } },
    { name: "b", body: { value: 2 } },
  ]);
  try {
    const results = await service.query("true", {
      select: "[modelId, name]",
    });
    assertEquals(results, [["model-001", "a"], ["model-001", "b"]]);
    assertEquals(hydrated, []);
  } finally {
    cleanup();
  }
});

Deno.test("DataQueryService.query: a body missing remotely too leaves empty attributes", async () => {
  const { service, hydrated, cleanup } = setupHydrationTest([
    { name: "a", body: { value: 1 }, remoteMissing: true },
  ]);
  try {
    const results = await service.query('name == "a"', {
      select: "content",
    });
    assertEquals(results, [{}]);
    assertEquals(hydrated, ["a"]);
  } finally {
    cleanup();
  }
});

Deno.test("DataQueryService.query: a foreign-namespace row is never sent to the hydrate hook", async () => {
  const { service, hydrated, cleanup } = setupHydrationTest([
    { name: "a", body: { value: 1 }, namespace: "infra" },
  ]);
  try {
    const results = await service.query('name == "a"') as DataRecord[];
    assertEquals(results.length, 1);
    assertEquals(results[0].attributes, {});
    assertEquals(hydrated, []);
  } finally {
    cleanup();
  }
});

Deno.test("DataQueryService.query: a row reached only on a later pass is downloaded too", async () => {
  // With an empty body "a" matches and fills the limit; once downloaded it
  // no longer matches, so the next pass reaches "b", also not yet synced.
  const { service, hydrated, cleanup } = setupHydrationTest([
    { name: "a", body: { flag: true } },
    { name: "b", body: { value: 2 } },
  ]);
  try {
    const results = await service.query("!has(attributes.flag)", {
      limit: 1,
    }) as DataRecord[];
    assertEquals(results.map((r) => r.name), ["b"]);
    assertEquals(results[0].attributes, { value: 2 });
    assertEquals(hydrated, ["a", "b"]);
  } finally {
    cleanup();
  }
});

Deno.test("DataQueryService.query: rows include rejects are never downloaded", async () => {
  const { service, hydrated, cleanup } = setupHydrationTest([
    { name: "a", body: { value: 1 } },
    { name: "b", body: { value: 2 } },
  ]);
  try {
    const results = await service.query("attributes.value > 0", {
      include: (record) => Promise.resolve(record.name !== "a"),
      limit: 10,
    }) as DataRecord[];
    assertEquals(results.map((r) => r.name), ["b"]);
    assertEquals(results[0].attributes, { value: 2 });
    assertEquals(hydrated, ["b"]);
  } finally {
    cleanup();
  }
});

Deno.test("DataQueryService.query: locally present bodies are read without the hook", async () => {
  const { service, hydrated, cleanup } = setupHydrationTest([
    { name: "a", body: { value: 1 }, local: true },
  ]);
  try {
    const results = await service.query('name == "a"') as DataRecord[];
    assertEquals(results[0].attributes, { value: 1 });
    assertEquals(hydrated, []);
  } finally {
    cleanup();
  }
});

Deno.test("DataQueryService.querySync: does not download lazily-synced bodies", () => {
  const { service, hydrated, cleanup } = setupHydrationTest([
    { name: "a", body: { value: 1 } },
  ]);
  try {
    const results = service.querySync('name == "a"') as DataRecord[];
    assertEquals(results[0].attributes, {});
    assertEquals(hydrated, []);
  } finally {
    cleanup();
  }
});

Deno.test("DataQueryService.query: later passes under a limit stay linear in body reads", async () => {
  // Every row matches while empty and stops matching once downloaded, so
  // each pass can only find new rows past what it already downloaded.
  const count = 32;
  const { service, hydrated, dataRepo, cleanup } = setupHydrationTest(
    Array.from({ length: count }, (_, i) => ({
      name: `row-${String(i).padStart(2, "0")}`,
      body: { flag: true },
    })),
  );
  try {
    const results = await service.query("!has(attributes.flag)", {
      limit: 1,
    });
    assertEquals(results, []);
    assertEquals(hydrated.length, count);
    const reads = [...dataRepo.reads.values()].reduce((a, b) => a + b, 0);
    // doubling passes read a bounded number of bodies per row; a rescan per
    // downloaded row would be quadratic
    assert(reads <= 6 * count, `${reads} body reads for ${count} rows`);
  } finally {
    cleanup();
  }
});

Deno.test("DataQueryService.query: a body missing remotely is requested once across include batches", async () => {
  const { service, hydrated, cleanup } = setupHydrationTest([
    { name: "gone", body: {}, remoteMissing: true },
    ...Array.from({ length: 9 }, (_, i) => ({
      name: `r${i + 1}`,
      body: { v: i + 1 },
      local: true,
    })),
  ]);
  try {
    const results = await service.query(
      'attributes.v > 0 || name == "gone"',
      {
        include: (record) =>
          Promise.resolve(record.name === "gone" || record.name === "r9"),
        limit: 2,
      },
    ) as DataRecord[];
    assertEquals(results.map((r) => r.name), ["gone", "r9"]);
    assertEquals(hydrated, ["gone"]);
  } finally {
    cleanup();
  }
});

Deno.test("DataQueryService.query: a metadata predicate under a limit downloads only the returned rows", async () => {
  const rows = Array.from({ length: 64 }, (_, i) => ({
    name: `row-${String(i).padStart(2, "0")}`,
    body: { v: i },
  }));
  for (const select of [undefined, "content"]) {
    const { service, hydrated, cleanup } = setupHydrationTest(rows);
    try {
      const results = await service.query('modelName == "ingest"', {
        limit: 2,
        select,
      });
      assertEquals(results.length, 2, `select=${select}`);
      assertEquals(hydrated, ["row-00", "row-01"], `select=${select}`);
    } finally {
      cleanup();
    }
  }
});

Deno.test("DataQueryService.query: with include, a metadata predicate downloads only the first batch", async () => {
  const { service, hydrated, cleanup } = setupHydrationTest(
    Array.from({ length: 64 }, (_, i) => ({
      name: `row-${String(i).padStart(2, "0")}`,
      body: { v: i },
    })),
  );
  try {
    const results = await service.query('modelName == "ingest"', {
      include: () => Promise.resolve(true),
      limit: 2,
    }) as DataRecord[];
    assertEquals(results.map((r) => r.name), ["row-00", "row-01"]);
    assertEquals(hydrated.length, 8);
  } finally {
    cleanup();
  }
});

Deno.test("DataQueryService.query: limit 0 still widens when downloaded rows stop matching", async () => {
  const count = 16;
  const { service, hydrated, dataRepo, cleanup } = setupHydrationTest(
    Array.from({ length: count }, (_, i) => ({
      name: `row-${String(i).padStart(2, "0")}`,
      body: { flag: true },
    })),
  );
  try {
    await service.query("!has(attributes.flag)", { limit: 0 });
    assertEquals(hydrated.length, count);
    const reads = [...dataRepo.reads.values()].reduce((a, b) => a + b, 0);
    assert(reads <= 6 * count, `${reads} body reads for ${count} rows`);
  } finally {
    cleanup();
  }
});

function writeStepVersions(catalog: CatalogStore, steps: string[]): void {
  steps.forEach((step, i) => {
    catalog.upsertNewVersion(makeRow({
      version: i + 1,
      id: `00000000-0000-1000-8000-00000000010${i}`,
      step_name: step,
    }));
  });
}

Deno.test("DataQueryService: implicit latest returns one version when workflow steps wrote the same name", () => {
  using t = setupTest();
  const { catalog, service } = t;
  writeStepVersions(catalog, ["s1", "s2"]);

  const results = service.querySync(
    'modelName == "ingest" && name == "my-data"',
  ) as DataRecord[];
  assertEquals(results.map((r) => [r.version, r.isLatest]), [[2, true]]);
  catalog.close();
});

Deno.test("DataQueryService: three steps across jobs return only the newest version", () => {
  using t = setupTest();
  const { catalog, service } = t;
  writeStepVersions(catalog, ["s1", "s2", "s3"]);

  const results = service.querySync('modelName == "ingest"') as DataRecord[];
  assertEquals(results.map((r) => r.version), [3]);
  catalog.close();
});

Deno.test("DataQueryService: history query reports older step versions as not latest", () => {
  using t = setupTest();
  const { catalog, service } = t;
  writeStepVersions(catalog, ["s1", "s2"]);

  const results = service.querySync(
    'modelName == "ingest" && version >= 0',
  ) as DataRecord[];
  assertEquals(
    results.map((r) => [r.version, r.isLatest]).sort(),
    [[1, false], [2, true]],
  );
  catalog.close();
});

Deno.test("DataQueryService: latestPerStep returns each step's latest version", () => {
  using t = setupTest();
  const { catalog, service } = t;
  writeStepVersions(catalog, ["s1", "s2", "s1"]);

  const results = service.querySync('modelName == "ingest"', {
    latestPerStep: true,
  }) as DataRecord[];
  assertEquals(
    results.map((r) => [r.stepName, r.version, r.isLatest]).sort(),
    [["s1", 3, true], ["s2", 2, false]],
  );
  catalog.close();
});

Deno.test("DataQueryService: latestPerStep with a history predicate returns every version", () => {
  using t = setupTest();
  const { catalog, service } = t;
  writeStepVersions(catalog, ["s1", "s2", "s1"]);

  const results = service.querySync('modelName == "ingest" && version >= 0', {
    latestPerStep: true,
  }) as DataRecord[];
  assertEquals(results.map((r) => r.version).sort(), [1, 2, 3]);
  catalog.close();
});

interface SpecVersion {
  spec: string;
  step?: string;
  lifecycle?: string;
}

function writeSpecVersions(
  catalog: CatalogStore,
  versions: SpecVersion[],
  dataName = "my-data",
): void {
  versions.forEach(({ spec, step = "", lifecycle = "active" }, i) => {
    catalog.upsertNewVersion(makeRow({
      data_name: dataName,
      version: i + 1,
      id: `00000000-0000-1000-8000-00000000020${i}`,
      spec_name: spec,
      step_name: step,
      lifecycle,
      tags: JSON.stringify({
        type: "resource",
        specName: spec,
        modelName: "ingest",
      }),
    }));
  });
}

function specVersions(
  service: DataQueryService,
  predicate: string,
  options?: { latestPerStep?: boolean },
): [string, number, boolean][] {
  return (service.querySync(predicate, options) as DataRecord[])
    .map((r): [string, number, boolean] => [r.specName, r.version, r.isLatest])
    .sort((a, b) => a[1] - b[1]);
}

Deno.test("DataQueryService: a pinned spec returns that spec's newest version when another spec wrote the name later", () => {
  using t = setupTest();
  const { catalog, service } = t;
  writeSpecVersions(catalog, [{ spec: "metrics" }, { spec: "server" }]);

  assertEquals(specVersions(service, 'specName == "metrics"'), [
    ["metrics", 1, false],
  ]);
  assertEquals(specVersions(service, 'specName == "server"'), [
    ["server", 2, true],
  ]);
  assertEquals(
    specVersions(service, 'modelName == "ingest" && specName == "metrics"'),
    [["metrics", 1, false]],
  );
  catalog.close();
});

Deno.test("DataQueryService: a pinned spec returns one version per name, the newest of that spec", () => {
  using t = setupTest();
  const { catalog, service } = t;
  writeSpecVersions(catalog, [
    { spec: "metrics" },
    { spec: "server" },
    { spec: "metrics" },
  ]);

  assertEquals(specVersions(service, 'specName == "metrics"'), [
    ["metrics", 3, true],
  ]);
  assertEquals(specVersions(service, 'specName == "server"'), [
    ["server", 2, false],
  ]);
  catalog.close();
});

Deno.test("DataQueryService: a deletion marker hides the older version of every spec of the name", () => {
  using t = setupTest();
  const { catalog, service } = t;
  writeSpecVersions(catalog, [
    { spec: "metrics" },
    { spec: "server" },
    { spec: "server", lifecycle: "deleted" },
  ]);

  assertEquals(specVersions(service, 'specName == "metrics"'), []);
  assertEquals(specVersions(service, 'specName == "server"'), [
    ["server", 3, true],
  ]);
  catalog.close();
});

Deno.test("DataQueryService: a deletion marker a later write of another spec replaced matches neither spec", () => {
  using t = setupTest();
  const { catalog, service } = t;
  writeSpecVersions(catalog, [
    { spec: "metrics" },
    { spec: "metrics", lifecycle: "deleted" },
    { spec: "server" },
  ]);

  assertEquals(specVersions(service, 'specName == "metrics"'), []);
  assertEquals(specVersions(service, 'specName == "server"'), [
    ["server", 3, true],
  ]);
  catalog.close();
});

Deno.test("DataQueryService: a predicate that does not pin one spec still reads the latest version of the name", () => {
  using t = setupTest();
  const { catalog, service } = t;
  writeSpecVersions(catalog, [{ spec: "metrics" }, { spec: "server" }]);

  const latestOnly: [string, number, boolean][] = [["server", 2, true]];
  assertEquals(specVersions(service, 'modelName == "ingest"'), latestOnly);
  assertEquals(
    specVersions(service, 'specName == "metrics" || specName == "server"'),
    latestOnly,
  );
  assertEquals(specVersions(service, 'specName != "none"'), latestOnly);
  assertEquals(specVersions(service, 'specName == ""'), []);
  catalog.close();
});

Deno.test("DataQueryService: a pinned spec with version or isLatest in the predicate reads history as before", () => {
  using t = setupTest();
  const { catalog, service } = t;
  writeSpecVersions(catalog, [
    { spec: "metrics" },
    { spec: "metrics" },
    { spec: "server" },
  ]);

  assertEquals(specVersions(service, 'specName == "metrics" && version >= 0'), [
    ["metrics", 1, false],
    ["metrics", 2, false],
  ]);
  assertEquals(
    specVersions(service, 'specName == "metrics" && isLatest == true'),
    [],
  );
  catalog.close();
});

Deno.test("DataQueryService: latestPerStep with a pinned spec returns each step's newest version of that spec", () => {
  using t = setupTest();
  const { catalog, service } = t;
  writeSpecVersions(catalog, [
    { spec: "metrics", step: "s1" },
    { spec: "server", step: "s1" },
    { spec: "metrics", step: "s2" },
    { spec: "server", step: "s1" },
  ]);
  const perStep = { latestPerStep: true };

  assertEquals(specVersions(service, 'specName == "metrics"', perStep), [
    ["metrics", 1, false],
    ["metrics", 3, false],
  ]);
  assertEquals(specVersions(service, 'specName == "server"', perStep), [
    ["server", 4, true],
  ]);

  catalog.upsertNewVersion(makeRow({
    version: 5,
    id: "00000000-0000-1000-8000-000000000205",
    spec_name: "metrics",
  }));
  assertEquals(specVersions(service, 'specName == "metrics"', perStep), [
    ["metrics", 5, true],
  ]);
  assertEquals(specVersions(service, 'specName == "server"', perStep), [
    ["server", 4, false],
  ]);
  catalog.close();
});

Deno.test("DataQueryService: a pinned spec neither returns a pending version nor lets it replace a published one", () => {
  using t = setupTest();
  const { catalog, service } = t;
  writeSpecVersions(catalog, [{ spec: "metrics" }, { spec: "server" }]);
  catalog.upsert(makeRow({
    version: 3,
    id: "00000000-0000-1000-8000-000000000203",
    spec_name: "metrics",
    is_latest: 0,
    is_pending: 1,
    pending_pid: 4242,
  }));

  assertEquals(specVersions(service, 'specName == "metrics"'), [
    ["metrics", 1, false],
  ]);
  catalog.close();
});

Deno.test("DataQueryService.queryPage: a sorted, limited page with a pinned spec holds that spec's newest version of each name", async () => {
  using t = setupTest();
  const { catalog, service } = t;
  writeSpecVersions(catalog, [{ spec: "metrics" }, { spec: "server" }], "a");
  writeSpecVersions(catalog, [{ spec: "server" }, { spec: "metrics" }], "b");
  writeSpecVersions(catalog, [{ spec: "server" }], "c");

  const page = await service.queryPage('specName == "metrics"', {
    sort: createQuerySort("createdAt", "asc"),
    limit: 5,
  });
  assertEquals(
    (page.results as DataRecord[]).map((r) => `${r.name}@${r.version}`).sort(),
    ["a@1", "b@2"],
  );
  catalog.close();
});

Deno.test("DataQueryService.latestDataNamesForSpec: lists a name once when several steps wrote it", () => {
  using t = setupTest();
  const { catalog, service } = t;
  writeStepVersions(catalog, ["s1", "s2"]);

  assertEquals(service.latestDataNamesForSpec("ingest", "result"), [
    "my-data",
  ]);
  catalog.close();
});

function writeContentItem(
  dir: string,
  catalog: CatalogStore,
  item: { name: string; id: string; contentType: string; bytes: Uint8Array },
): void {
  const itemDir = join(dir, ".swamp", "data", "test-model", "model-001");
  const dataDir = join(itemDir, item.name, "1");
  ensureDirSync(dataDir);
  Deno.writeFileSync(join(dataDir, "raw"), item.bytes);
  Deno.writeTextFileSync(
    join(dataDir, "metadata.yaml"),
    stringifyYaml({
      name: item.name,
      id: item.id,
      version: 1,
      contentType: item.contentType,
      lifetime: "infinite",
      garbageCollection: 10,
      streaming: false,
      tags: { type: "resource", specName: "result", modelName: "ingest" },
      ownerDefinition: { ownerType: "model-method", ownerRef: "test" },
      createdAt: "2026-01-01T00:00:00.000Z",
    }),
  );
  Deno.writeTextFileSync(join(itemDir, item.name, "latest"), "1");
  catalog.upsert(makeRow({
    data_name: item.name,
    id: item.id,
    content_type: item.contentType,
  }));
}

// A PNG signature: 0x89 is never a valid leading UTF-8 byte.
const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a]);
// A UTF-16LE byte-order mark followed by "hi": not valid UTF-8.
const UTF16_BYTES = new Uint8Array([0xff, 0xfe, 0x68, 0x00, 0x69, 0x00]);

async function withContentItems(
  fn: (
    ctx: {
      dir: string;
      catalog: CatalogStore;
      service: DataQueryService;
      reads: string[];
    },
  ) => void | Promise<void>,
  options: { namespace?: string } = {},
): Promise<void> {
  const dir = Deno.makeTempDirSync({ prefix: "swamp-query-binary-" });
  const catalog = new CatalogStore(join(dir, ".swamp", "data", "_catalog.db"));
  try {
    catalog.markPopulated();
    writeContentItem(dir, catalog, {
      name: "notes",
      id: "00000000-0000-1000-8000-000000000011",
      contentType: "text/plain",
      bytes: new TextEncoder().encode("hello world"),
    });
    writeContentItem(dir, catalog, {
      name: "logo",
      id: "00000000-0000-1000-8000-000000000012",
      contentType: "image/png",
      bytes: PNG_BYTES,
    });
    writeContentItem(dir, catalog, {
      name: "legacy",
      id: "00000000-0000-1000-8000-000000000013",
      contentType: "text/plain",
      bytes: UTF16_BYTES,
    });
    writeContentItem(dir, catalog, {
      name: "info",
      id: "00000000-0000-1000-8000-000000000014",
      contentType: "application/json",
      bytes: new TextEncoder().encode('{"kernel":"6.1"}'),
    });
    const dataRepo = new FileSystemUnifiedDataRepository(
      dir,
      undefined,
      catalog,
      undefined,
      undefined,
      options.namespace === undefined
        ? undefined
        : createNamespace(options.namespace),
    );
    const reads: string[] = [];
    const getContentSync = dataRepo.getContentSync.bind(dataRepo);
    dataRepo.getContentSync = (type, modelId, dataName, version) => {
      reads.push(dataName);
      return getContentSync(type, modelId, dataName, version);
    };
    // query() reads projected content through the async getContent, which can
    // download a lazily-synced body
    const getContent = dataRepo.getContent.bind(dataRepo);
    dataRepo.getContent = (type, modelId, dataName, version) => {
      reads.push(dataName);
      return getContent(type, modelId, dataName, version);
    };
    await fn({
      dir,
      catalog,
      service: new DataQueryService(catalog, dataRepo),
      reads,
    });
  } finally {
    catalog.close();
    if (Deno.build.os === "windows") {
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(dir, { recursive: true });
    }
  }
}

const ENCODED_SELECT =
  '{"content": content, "contentEncoding": contentEncoding}';

Deno.test("DataQueryService: select content returns binary bytes base64-encoded", async () => {
  await withContentItems(({ service }) => {
    assertEquals(
      service.querySync('name == "logo"', { select: ENCODED_SELECT }),
      [{ content: PNG_BYTES.toBase64(), contentEncoding: "base64" }],
    );
  });
});

Deno.test("DataQueryService: select content base64-encodes text whose bytes are not UTF-8", async () => {
  await withContentItems(({ service }) => {
    assertEquals(
      service.querySync('name == "legacy"', { select: ENCODED_SELECT }),
      [{ content: UTF16_BYTES.toBase64(), contentEncoding: "base64" }],
    );
  });
});

Deno.test("DataQueryService: select content returns UTF-8 text and JSON attributes as before", async () => {
  await withContentItems(({ service }) => {
    assertEquals(
      service.querySync('name == "notes"', { select: ENCODED_SELECT }),
      [{ content: "hello world", contentEncoding: "utf-8" }],
    );
    assertEquals(
      service.querySync('name == "info"', { select: ENCODED_SELECT }),
      [{ content: { kernel: "6.1" }, contentEncoding: "utf-8" }],
    );
    assertEquals(
      service.querySync('name == "notes"', { select: "content" }),
      ["hello world"],
    );
  });
});

Deno.test("DataQueryService: select contentEncoding alone reads the bytes", async () => {
  await withContentItems(({ service, reads }) => {
    assertEquals(
      service.querySync('name == "logo"', { select: "contentEncoding" }),
      ["base64"],
    );
    assertEquals(reads, ["logo"]);
  });
});

Deno.test("DataQueryService: select content is null when the bytes are not on this host", async () => {
  await withContentItems(({ catalog, service }) => {
    catalog.upsert(makeRow({
      data_name: "gone",
      id: "00000000-0000-1000-8000-000000000015",
      content_type: "image/png",
    }));
    catalog.upsert(makeRow({
      namespace: "other-repo",
      data_name: "theirs",
      id: "00000000-0000-1000-8000-000000000016",
      content_type: "image/png",
    }));
    catalog.upsert(makeRow({
      namespace: "other-repo",
      data_name: "their-state",
      id: "00000000-0000-1000-8000-000000000017",
      content_type: "application/json",
    }));
    assertEquals(
      service.querySync(
        'name == "gone" || name == "theirs" || name == "their-state"',
        { select: ENCODED_SELECT },
      ),
      [
        { content: null, contentEncoding: null },
        { content: null, contentEncoding: null },
        { content: null, contentEncoding: null },
      ],
    );
  });
});

Deno.test("DataQueryService: a predicate reading content on a binary item fails, naming it", async () => {
  await withContentItems(({ service, reads }) => {
    const error = assertThrows(
      () => service.querySync('content.contains("PNG")'),
      BinaryContentPredicateError,
    );
    assertEquals(error.item.name, "logo");
    assertEquals(error.item.contentType, "image/png");
    assertStringIncludes(error.message, "ingest/logo version 1");
    assertStringIncludes(error.message, 'contentType.startsWith("text/")');
    assertStringIncludes(error.message, "JSON, YAML, XML or TOML");
    // The check uses the catalog's content type, never the binary's bytes.
    assertEquals(reads.includes("logo"), false);
  });
});

Deno.test("DataQueryService: the async query fails the same way", async () => {
  await withContentItems(async ({ service }) => {
    await assertRejects(
      () => service.query('content == "x"'),
      BinaryContentPredicateError,
    );
  });
});

Deno.test("DataQueryService: a binary content read absorbed by CEL still fails", async () => {
  await withContentItems(({ service }) => {
    assertThrows(
      () => service.querySync('content == "x" || true'),
      BinaryContentPredicateError,
    );
  });
});

Deno.test("DataQueryService: a contentType guard keeps a content predicate off binary items", async () => {
  await withContentItems(({ service, reads }) => {
    const results = service.querySync(
      'contentType.startsWith("text/") && content.contains("hello")',
    ) as DataRecord[];
    assertEquals(results.map((r) => r.name), ["notes"]);
    assertEquals(reads.includes("logo"), false);
  });
});

Deno.test("DataQueryService: a text content predicate still decodes leniently", async () => {
  await withContentItems(({ service }) => {
    const results = service.querySync(
      'name == "legacy" && content.contains("h")',
    ) as DataRecord[];
    assertEquals(results.map((r) => r.name), ["legacy"]);
  });
});

Deno.test("DataQueryService: an unreadable binary item is dropped, not reported", async () => {
  await withContentItems(async ({ service }) => {
    const results = await service.query('content.contains("hello")', {
      include: (record) => Promise.resolve(record.name !== "logo"),
    }) as DataRecord[];
    assertEquals(results.map((r) => r.name), ["notes"]);
  });
});

Deno.test("DataQueryService: a readable binary item fails the query under include", async () => {
  await withContentItems(async ({ service }) => {
    const error = await assertRejects(
      () =>
        service.query('content.contains("hello")', {
          include: () => Promise.resolve(true),
        }),
      BinaryContentPredicateError,
    );
    assertEquals(error.item.name, "logo");
  });
});

Deno.test("DataQueryService: a binary item past the limit fails neither with nor without include", async () => {
  await withContentItems(async ({ service }) => {
    // `notes` matches first and fills the page; `logo` comes after it.
    const predicate = 'content.contains("hello")';
    const local = service.querySync(predicate, { limit: 1 }) as DataRecord[];
    assertEquals(local.map((r) => r.name), ["notes"]);
    // With include, matching runs ahead in batches and reaches `logo`, but
    // the page is already full there, so the outcome is the same.
    const served = await service.query(predicate, {
      limit: 1,
      include: () => Promise.resolve(true),
    }) as DataRecord[];
    assertEquals(served.map((r) => r.name), ["notes"]);
  });
});

Deno.test("DataQueryService: under include, a binary item before the page fills still fails", async () => {
  await withContentItems(async ({ service }) => {
    // `notes` is rejected, so the page is still empty when `logo` is reached.
    await assertRejects(
      () =>
        service.query('content.contains("hello")', {
          limit: 1,
          include: (record) => Promise.resolve(record.name !== "notes"),
        }),
      BinaryContentPredicateError,
    );
  });
});

Deno.test("DataQueryService: include decides before select reads any bytes", async () => {
  await withContentItems(async ({ service, reads }) => {
    const results = await service.query("true", {
      select: ENCODED_SELECT,
      include: (record) => Promise.resolve(record.name === "notes"),
    });
    assertEquals(results, [{
      content: "hello world",
      contentEncoding: "utf-8",
    }]);
    // JSON attributes load while matching; no other body is read for a record
    // include rejects
    assertEquals(reads.filter((name) => name !== "info"), ["notes"]);
  });
});

Deno.test("DataQueryService: contentEncoding is not a predicate field", async () => {
  await withContentItems(({ service }) => {
    assertThrows(
      () => service.querySync('contentEncoding == "base64"'),
      UserError,
      "contentEncoding",
    );
  });
});

Deno.test("DataQueryService: select content reads a legacy row stamped with the empty namespace", async () => {
  // Rows written before the repository set a namespace keep "", but their
  // bytes are this repository's own.
  await withContentItems(({ service }) => {
    assertEquals(
      service.querySync('name == "notes"', { select: ENCODED_SELECT }),
      [{ content: "hello world", contentEncoding: "utf-8" }],
    );
  }, { namespace: "infra" });
});

Deno.test("DataQueryService: a content predicate reads text types beyond text/*", async () => {
  await withContentItems(({ dir, catalog, service }) => {
    writeContentItem(dir, catalog, {
      name: "manifest",
      id: "00000000-0000-1000-8000-000000000018",
      contentType: "application/xml; charset=utf-8",
      bytes: new TextEncoder().encode("<hello/>"),
    });
    const results = service.querySync(
      'name == "manifest" && content.contains("hello")',
    ) as DataRecord[];
    assertEquals(results.map((r) => r.name), ["manifest"]);
  });
});

const OLD_ID = "11111111-1111-4111-8111-111111111111";
const NEW_ID = "22222222-2222-4222-8222-222222222222";

function setupModelTest(
  definitions: Record<string, ResolvedModelReference> = {
    ingest: { modelType: "test-model", modelId: NEW_ID },
    [NEW_ID]: { modelType: "test-model", modelId: NEW_ID },
  },
) {
  const dir = Deno.makeTempDirSync({ prefix: "swamp-query-test-" });
  const catalog = new CatalogStore(join(dir, ".swamp", "data", "_catalog.db"));
  catalog.markPopulated();
  const dataRepo = new FileSystemUnifiedDataRepository(dir, undefined, catalog);
  const lookups: string[] = [];
  const service = new DataQueryService(catalog, dataRepo);
  const modelResolver: ModelReferenceResolver = (idOrName) => {
    lookups.push(idOrName);
    const found = definitions[idOrName];
    return found
      ? Promise.resolve(found)
      : Promise.reject(new UserError(`Model not found: ${idOrName}`));
  };
  const query = (predicate: string, options: DataQueryOptions = {}) =>
    service.query(predicate, { ...options, modelResolver });
  // A model deleted and recreated under the same name: both ids carry the
  // modelName tag "ingest", and only NEW_ID is the current definition.
  catalog.upsert(makeRow({ model_id: OLD_ID, id: "old-data" }));
  catalog.upsert(makeRow({ model_id: NEW_ID, id: "new-data" }));
  return {
    catalog,
    service,
    query,
    lookups,
    ...cleanupOnDispose(catalog, dir),
  };
}

Deno.test("DataQueryService model(): matches the resolved definition, not every row tagged with its name", async () => {
  using t = setupModelTest();
  const { catalog, query } = t;
  const byTag = await query('modelName == "ingest"') as DataRecord[];
  assertEquals(byTag.length, 2);

  const byName = await query(
    'model("ingest") && name == "my-data"',
  ) as DataRecord[];
  assertEquals(byName.map((r) => r.id), ["new-data"]);

  const byId = await query(`model("${NEW_ID}")`) as DataRecord[];
  assertEquals(byId.map((r) => r.id), ["new-data"]);
  catalog.close();
});

Deno.test("DataQueryService model(): matches data whose modelName tag differs or is empty", async () => {
  using t = setupModelTest();
  const { catalog, query } = t;
  // Written before a model rename, and before the modelName tag existed.
  catalog.upsert(
    makeRow({ model_id: NEW_ID, data_name: "pre-rename", model_name: "old" }),
  );
  catalog.upsert(
    makeRow({ model_id: NEW_ID, data_name: "untagged", model_name: "" }),
  );
  const results = await query('model("ingest")') as DataRecord[];
  assertEquals(results.map((r) => r.name).sort(), [
    "my-data",
    "pre-rename",
    "untagged",
  ]);
  catalog.close();
});

Deno.test("DataQueryService model(): a spec name beside model() is pushed as +spec_name", async () => {
  using t = setupModelTest();
  const { catalog, query } = t;
  catalog.upsert(
    makeRow({
      model_id: NEW_ID,
      id: "raw-data",
      data_name: "raw",
      spec_name: "raw",
      tags: '{"type":"resource","specName":"raw","modelName":"ingest"}',
    }),
  );
  const filters = recordedFilters(catalog);

  const results = await query(
    'model("ingest") && specName == "result"',
  ) as DataRecord[];
  assertEquals(results.map((r) => r.id), ["new-data"]);
  assertEquals(filters.length, 1);
  assertStringIncludes(filters[0], "+spec_name = ?");
  catalog.close();
});

Deno.test("DataQueryService model(): requires the definition's model type too", async () => {
  using t = setupModelTest();
  const { catalog, query } = t;
  catalog.upsert(
    makeRow({ type_normalized: "other-type", model_id: NEW_ID, id: "x" }),
  );
  const results = await query('model("ingest")') as DataRecord[];
  assertEquals(results.map((r) => r.id), ["new-data"]);
  catalog.close();
});

Deno.test("DataQueryService model(): an unknown model fails the query, before the catalog is read", async () => {
  using t = setupModelTest();
  const { catalog, query } = t;
  catalog.invalidate();
  await assertRejects(
    () => query('model("missing") || model("ingest")'),
    UserError,
    "Model not found: missing",
  );
  assertEquals(catalog.isPopulated(), false, "no backfill ran");
  catalog.close();
});

Deno.test("DataQueryService model(): resolves each distinct reference once", async () => {
  using t = setupModelTest({
    ingest: { modelType: "test-model", modelId: NEW_ID },
    x: { modelType: "test-model", modelId: OLD_ID },
  });
  const { catalog, query, lookups } = t;
  await query('model("ingest") && (model("ingest") || !model("x"))');
  assertEquals(lookups, ["ingest", "x"]);
  catalog.close();
});

Deno.test("DataQueryService model(): an unknown field fails before any model lookup", async () => {
  using t = setupModelTest();
  const { catalog, query, lookups } = t;
  await assertRejects(
    () => query('model("ingest") && bogus == 1'),
    UserError,
    "Unknown field",
  );
  assertEquals(lookups, []);
  catalog.close();
});

Deno.test("DataQueryService model(): composes with include and limit", async () => {
  using t = setupModelTest();
  const { catalog, query } = t;
  catalog.upsert(makeRow({ model_id: NEW_ID, data_name: "second" }));
  const results = await query('model("ingest")', {
    limit: 1,
    include: (record) => Promise.resolve(record.name === "second"),
  }) as DataRecord[];
  assertEquals(results.map((r) => r.name), ["second"]);
  catalog.close();
});

Deno.test("DataQueryService model(): concurrent queries keep their own resolutions", async () => {
  using t = setupModelTest({
    ingest: { modelType: "test-model", modelId: NEW_ID },
    old: { modelType: "test-model", modelId: OLD_ID },
  });
  const { catalog, service, query } = t;
  const [a, b] = await Promise.all([
    query('model("ingest")'),
    query('model("old")'),
  ]) as [DataRecord[], DataRecord[]];
  assertEquals(a.map((r) => r.id), ["new-data"]);
  assertEquals(b.map((r) => r.id), ["old-data"]);
  assertEquals(
    (service.querySync('modelName == "ingest"') as DataRecord[]).length,
    2,
  );
  catalog.close();
});

Deno.test("DataQueryService model(): querySync and a query without a resolver reject it", async () => {
  using t = setupModelTest();
  const { catalog, service } = t;
  assertThrows(
    () => service.querySync('model("ingest")'),
    UserError,
    "only available in swamp data query",
  );
  await assertRejects(
    () => service.query('model("ingest")'),
    UserError,
    "only available in swamp data query",
  );
  catalog.close();
});

Deno.test("DataQueryService model(): rejected in --select, malformed or not", async () => {
  using t = setupModelTest();
  const { catalog, query } = t;
  for (const select of ['model("ingest")', "model(name)"]) {
    await assertRejects(
      () => query('name == "my-data"', { select }),
      UserError,
      "not in --select",
    );
  }
  await assertRejects(
    () => query("model(name)"),
    UserError,
    "one model name or definition id",
  );
  catalog.close();
});

/**
 * A populated catalog over a real repository, so renames write their markers
 * to disk — data query confirms every forward against them.
 */
function setupRenameTest() {
  const dir = Deno.makeTempDirSync({ prefix: "swamp-query-forwards-" });
  const catalog = new CatalogStore(join(dir, ".swamp", "data", "_catalog.db"));
  catalog.markPopulated();
  const dataRepo = new FileSystemUnifiedDataRepository(dir, undefined, catalog);
  const service = new DataQueryService(catalog, dataRepo);
  const type = ModelType.create("test/model");
  const save = async (name: string, modelId: string) => {
    const data = Data.create({
      name,
      contentType: "text/plain",
      lifetime: "infinite",
      garbageCollection: 10,
      tags: { type: "resource", modelName: "ingest" },
      ownerDefinition: { ownerType: "model-method", ownerRef: "test" },
    });
    await dataRepo.save(type, modelId, data, new TextEncoder().encode(name));
    return data;
  };
  const rename = (modelId: string, from: string, to: string) =>
    dataRepo.rename(type, modelId, from, to);
  return {
    catalog,
    service,
    dataRepo,
    type,
    save,
    rename,
    ...cleanupOnDispose(catalog, dir),
  };
}

const names = (records: unknown) =>
  (records as DataRecord[]).map((r) => r.name);

Deno.test("DataQueryService rename forwards: a latest read by the old name returns the renamed item", async () => {
  using t = setupRenameTest();
  const { catalog, service, save, rename } = t;
  const modelId = crypto.randomUUID();
  await save("old", modelId);
  await rename(modelId, "old", "new");

  assertEquals(names(service.querySync('name == "old"')), ["new"]);
  assertEquals(
    names(service.querySync('modelName == "ingest" && name == "old"')),
    ["new"],
  );
  catalog.close();
});

Deno.test("DataQueryService rename forwards: follows a chain up to five hops", async () => {
  using t = setupRenameTest();
  const { catalog, service, save, rename } = t;
  const modelId = crypto.randomUUID();
  const chain = ["n0", "n1", "n2", "n3", "n4", "n5", "n6"];
  await save(chain[0], modelId);
  for (let i = 0; i < chain.length - 1; i++) {
    await rename(modelId, chain[i], chain[i + 1]);
  }

  // n1 → n6 is five hops; n0 → n6 is six, past the limit, as data get.
  assertEquals(names(service.querySync('name == "n1"')), ["n6"]);
  assertEquals(service.querySync('name == "n0"'), []);
  catalog.close();
});

Deno.test("DataQueryService rename forwards: a forward with no rename marker on disk is not followed", async () => {
  using t = setupRenameTest();
  const { catalog, service, type, save } = t;
  const modelId = crypto.randomUUID();
  await save("new", modelId);
  // A forward left behind, e.g. after another machine deleted the old name
  // or wrote it again; the cycle case is the same: no marker confirms it.
  catalog.recordRename({
    namespace: "",
    type_normalized: type.normalized,
    model_id: modelId,
    data_name: "old",
    renamed_to: "new",
  });
  catalog.recordRename({
    namespace: "",
    type_normalized: type.normalized,
    model_id: modelId,
    data_name: "new",
    renamed_to: "old",
  });

  assertEquals(service.querySync('name == "old"'), []);
  assertEquals(names(service.querySync('name == "new"')), ["new"]);
  catalog.close();
});

Deno.test("DataQueryService rename forwards: the old name written again is read as itself", async () => {
  using t = setupRenameTest();
  const { catalog, service, save, rename, type } = t;
  const modelId = crypto.randomUUID();
  await save("old", modelId);
  await rename(modelId, "old", "new");
  const rewritten = await save("old", modelId);
  // Even a forward the write did not clear is refuted by the marker on disk.
  catalog.recordRename({
    namespace: "",
    type_normalized: type.normalized,
    model_id: modelId,
    data_name: "old",
    renamed_to: "new",
  });

  const results = service.querySync('name == "old"') as DataRecord[];
  assertEquals(results.map((r) => r.id), [rewritten.id]);
  catalog.close();
});

Deno.test("DataQueryService rename forwards: only the renamed model's target row matches", async () => {
  using t = setupRenameTest();
  const { catalog, service, save, rename } = t;
  const renamedModel = crypto.randomUUID();
  const otherModel = crypto.randomUUID();
  await save("old", renamedModel);
  await rename(renamedModel, "old", "new");
  await save("new", otherModel);

  const results = service.querySync('name == "old"') as DataRecord[];
  assertEquals(results.map((r) => r.modelId), [renamedModel]);
  catalog.close();
});

Deno.test("DataQueryService rename forwards: versioned and non-equality name terms do not follow", async () => {
  using t = setupRenameTest();
  const { catalog, service, save, rename } = t;
  const modelId = crypto.randomUUID();
  await save("old", modelId);
  await rename(modelId, "old", "new");

  assertEquals(service.querySync('name == "old" && version >= 0'), []);
  assertEquals(service.querySync('name == "old" && isLatest == true'), []);
  assertEquals(service.querySync('name in ["old"]'), []);
  assertEquals(service.querySync('name == "old" || name == "zzz"'), []);
  catalog.close();
});

Deno.test("DataQueryService rename forwards: an unreadable marker skips that model instead of failing the query", async () => {
  using t = setupRenameTest();
  const { catalog, service, dataRepo, type, save, rename } = t;
  const corruptModel = crypto.randomUUID();
  const otherModel = crypto.randomUUID();
  await save("old", corruptModel);
  await rename(corruptModel, "old", "new");
  await save("old", otherModel);
  const latest = dataRepo.getLatestVersionSync(type, corruptModel, "old")!;
  Deno.writeTextFileSync(
    dataRepo.getMetadataPath(type, corruptModel, "old", latest),
    "lifecycle: [unclosed",
  );

  const results = service.querySync('name == "old"') as DataRecord[];
  assertEquals(results.map((r) => r.modelId), [otherModel]);
  catalog.close();
});

Deno.test("DataQueryService rename forwards: --select sees the item's current name", async () => {
  using t = setupRenameTest();
  const { catalog, service, save, rename } = t;
  const modelId = crypto.randomUUID();
  await save("old", modelId);
  await rename(modelId, "old", "new");
  assertEquals(
    await service.query('name == "old"', { select: "name" }),
    ["new"],
  );
  catalog.close();
});

Deno.test("DataQueryService rename forwards: backfill restores forwards from disk and keeps ones its walk cannot see, async and sync", async () => {
  for (const sync of [false, true]) {
    const dir = Deno.makeTempDirSync({ prefix: "swamp-query-forwards-" });
    const catalog = new CatalogStore(
      join(dir, ".swamp", "data", "_catalog.db"),
    );
    using _cleanup = cleanupOnDispose(catalog, dir);
    const dataRepo = new FileSystemUnifiedDataRepository(
      dir,
      undefined,
      catalog,
    );
    const service = new DataQueryService(catalog, dataRepo);
    const type = ModelType.create("test/model");
    const modelId = crypto.randomUUID();
    await dataRepo.save(
      type,
      modelId,
      Data.create({
        name: "old",
        contentType: "text/plain",
        lifetime: "infinite",
        garbageCollection: 10,
        tags: { type: "resource", modelName: "ingest" },
        ownerDefinition: { ownerType: "model-method", ownerRef: "test" },
      }),
      new TextEncoder().encode("hello"),
    );
    await dataRepo.rename(type, modelId, "old", "new");

    // Lose the rename's write-through, and record a forward for a model whose
    // directory is not on disk, as a lazily hydrated walk would miss it.
    catalog.removeRename("", type.normalized, modelId, "old");
    const unseenModel = crypto.randomUUID();
    catalog.recordRename({
      namespace: "",
      type_normalized: type.normalized,
      model_id: unseenModel,
      data_name: "elsewhere",
      renamed_to: "there",
    });
    catalog.invalidate();

    const results = sync
      ? service.querySync('name == "old"') as DataRecord[]
      : await service.query('name == "old"') as DataRecord[];
    assertEquals(results.map((r) => r.name), ["new"]);
    assertEquals(
      catalog.findRenameTarget("", type.normalized, unseenModel, "elsewhere"),
      "there",
    );
    catalog.close();
  }
});

Deno.test("DataQueryService rename forwards: a model() scope reads no other model's markers", async () => {
  using t = setupRenameTest();
  const { catalog, service, dataRepo, type, save, rename } = t;
  const scoped = crypto.randomUUID();
  const other = crypto.randomUUID();
  await save("old", scoped);
  await rename(scoped, "old", "new");
  await save("old", other);
  await rename(other, "old", "renamed-elsewhere");
  // Corrupt the other model's marker: a scoped query must not even read it.
  const latest = dataRepo.getLatestVersionSync(type, other, "old")!;
  Deno.writeTextFileSync(
    dataRepo.getMetadataPath(type, other, "old", latest),
    "lifecycle: [unclosed",
  );
  const reads: string[] = [];
  const findByNameSync = dataRepo.findByNameSync.bind(dataRepo);
  dataRepo.findByNameSync = (t, modelId, name, version) => {
    reads.push(modelId);
    return findByNameSync(t, modelId, name, version);
  };

  const results = await service.query('model("m") && name == "old"', {
    modelResolver: () =>
      Promise.resolve({ modelType: type.normalized, modelId: scoped }),
  }) as DataRecord[];

  assertEquals(results.map((r) => r.name), ["new"]);
  assertEquals(reads.includes(other), false);
  catalog.close();
});

Deno.test("DataQueryService rename forwards: a stale catalog row under the old name is not returned beside the forwarded item", async () => {
  using t = setupRenameTest();
  const { catalog, service, type, save, rename } = t;
  const modelId = crypto.randomUUID();
  const original = await save("old", modelId);
  await rename(modelId, "old", "new");
  // As a rename synced from another machine leaves it: the old name's row is
  // still latest in this catalog, though the marker on disk forwards it.
  catalog.upsert({
    namespace: "",
    type_normalized: type.normalized,
    model_id: modelId,
    data_name: "old",
    id: original.id,
    version: 1,
    is_latest: 1,
    is_step_latest: 1,
    model_name: "ingest",
    spec_name: "",
    data_type: "resource",
    content_type: "text/plain",
    lifetime: "infinite",
    garbage_collection: "10",
    lifecycle: "active",
    owner_type: "model-method",
    streaming: 0,
    size: 3,
    created_at: "2026-01-01T00:00:00.000Z",
    tags: "{}",
    owner_ref: "test",
    workflow_run_id: "",
    workflow_name: "",
    job_name: "",
    step_name: "",
    source: "",
  });

  assertEquals(names(service.querySync('name == "old"')), ["new"]);
  catalog.close();
});

function seedModelIdentities(catalog: CatalogStore): void {
  catalog.upsert(makeRow({
    type_normalized: "test-model",
    model_id: "model-001",
    data_name: "a",
    id: "data-a",
  }));
  catalog.upsert(makeRow({
    type_normalized: "test-model",
    model_id: "model-002",
    data_name: "b",
    id: "data-b",
    model_name: "other",
  }));
  catalog.upsert(makeRow({
    type_normalized: "other-model",
    model_id: "model-001",
    data_name: "c",
    id: "data-c",
  }));
}

function spyRowSources(
  catalog: CatalogStore,
  spy: (source: CatalogRowSource) => void,
): void {
  spy(catalog);
  const openReadSnapshot = catalog.openReadSnapshot.bind(catalog);
  catalog.openReadSnapshot = () => {
    const snapshot = openReadSnapshot();
    if (snapshot) spy(snapshot);
    return snapshot;
  };
}

function recordedFilters(catalog: CatalogStore): string[] {
  const filters: string[] = [];
  spyRowSources(catalog, (source) => {
    const original = source.iterateFiltered.bind(source);
    source.iterateFiltered = (where, params) => {
      filters.push(where);
      return original(where, params);
    };
  });
  return filters;
}

function sortedNames(results: unknown[]): string[] {
  return (results as DataRecord[]).map((r) => r.name).sort();
}

Deno.test("DataQueryService: pushes modelType and modelId literal equalities down to SQL", () => {
  using t = setupTest();
  const { catalog, service } = t;
  seedModelIdentities(catalog);
  const filters = recordedFilters(catalog);

  const results = service.querySync(
    'modelType == "test-model" && modelId == "model-001"',
  );
  assertEquals(sortedNames(results), ["a"]);
  assertEquals(filters.length, 1);
  assertStringIncludes(filters[0], "type_normalized = ?");
  assertStringIncludes(filters[0], "model_id = ?");
  catalog.close();
});

Deno.test("DataQueryService: modelType and modelId pushdown matches the unpushed predicate", () => {
  using t = setupTest();
  const { catalog, service } = t;
  seedModelIdentities(catalog);

  const cases: Array<[string, string]> = [
    ['modelId == "model-001"', 'modelId in ["model-001"]'],
    ['modelType == "test-model"', 'modelType in ["test-model"]'],
    [
      'modelType == "test-model" && modelId == "model-002"',
      'modelType in ["test-model"] && modelId in ["model-002"]',
    ],
    [
      'modelId == "model-002" || modelType == "other-model"',
      'modelId in ["model-002"] || modelType in ["other-model"]',
    ],
    ['modelId != "model-001"', '!(modelId in ["model-001"])'],
  ];
  for (const [pushed, unpushed] of cases) {
    assertEquals(
      sortedNames(service.querySync(pushed)),
      sortedNames(service.querySync(unpushed)),
      pushed,
    );
  }
  catalog.close();
});

Deno.test("DataQueryService: does not push modelId down from an OR branch", () => {
  using t = setupTest();
  const { catalog, service } = t;
  seedModelIdentities(catalog);
  const filters = recordedFilters(catalog);

  service.querySync('modelId == "model-002" || name == "a"');
  assertEquals(filters.length, 1);
  assertEquals(filters[0].includes("model_id = ?"), false);
  catalog.close();
});

function seedSpecRows(catalog: CatalogStore): void {
  const rows = [
    ["model-001", "ingest", "result"],
    ["model-001", "ingest", "raw"],
    ["model-002", "scanner", "result"],
  ];
  for (const [i, [modelId, modelName, specName]] of rows.entries()) {
    catalog.upsert(makeRow({
      id: `00000000-0000-1000-8000-00000000060${i}`,
      data_name: `d${i}`,
      model_id: modelId,
      model_name: modelName,
      spec_name: specName,
      tags: JSON.stringify({ type: "resource", specName, modelName }),
    }));
  }
}

Deno.test("DataQueryService pushdown: a spec name beside a model name or id is pushed as +spec_name, so the planner searches the narrower index", () => {
  using t = setupTest();
  const { catalog, service } = t;
  seedSpecRows(catalog);
  const filters = recordedFilters(catalog);

  const cases: Array<[string, string[]]> = [
    ['modelName == "ingest" && specName == "result"', ["d0"]],
    [
      'modelType == "test-model" && modelId == "model-001" && specName == "result"',
      ["d0"],
    ],
    ['modelId == "model-002" && specName == "result"', ["d2"]],
  ];
  for (const [predicate, expected] of cases) {
    filters.length = 0;
    assertEquals(sortedNames(service.querySync(predicate)), expected);
    assertEquals(filters.length, 1, predicate);
    assertStringIncludes(filters[0], "+spec_name = ?", predicate);
  }
  catalog.close();
});

Deno.test("DataQueryService pushdown: a spec name alone is pushed as spec_name, so its own index still serves the read", () => {
  using t = setupTest();
  const { catalog, service } = t;
  seedSpecRows(catalog);
  const filters = recordedFilters(catalog);

  assertEquals(
    sortedNames(service.querySync('specName == "result"')),
    ["d0", "d2"],
  );
  assertEquals(filters.length, 1);
  assertStringIncludes(filters[0], "spec_name = ?");
  assertEquals(filters[0].includes("+spec_name"), false);
  catalog.close();
});

const staleBody = new TextEncoder().encode('{"value":1}');

Deno.test("DataQueryService.query: a local body shorter than its row is downloaded again", async () => {
  const { service, hydrated, cleanup } = setupHydrationTest([
    { name: "a", body: { value: 1, appended: true }, staleLocal: staleBody },
  ]);
  try {
    const results = await service.query(
      "attributes.appended == true",
    ) as DataRecord[];
    assertEquals(results.map((r) => r.name), ["a"]);
    assertEquals(results[0].attributes, { value: 1, appended: true });
    assertEquals(hydrated, ["a"]);
  } finally {
    cleanup();
  }
});

Deno.test("DataQueryService.query: a body the remote also holds short reads as data get reads it", async () => {
  const short = new TextEncoder().encode("line1\n");
  const { service, dataRepo, hydrated, cleanup } = setupHydrationTest([
    {
      name: "log",
      body: null,
      bytes: new TextEncoder().encode("line1\nline2\n"),
      contentType: "text/plain",
      staleLocal: short,
      remoteBytes: short,
    },
  ]);
  try {
    const results = await service.query('name == "log"', {
      select: "content",
    });
    const viaGet = await dataRepo.getContent(
      ModelType.create("test-model"),
      "model-001",
      "log",
      1,
    );
    assertEquals(results, ["line1\n"]);
    assertEquals(new TextDecoder().decode(viaGet!), "line1\n");
    assertEquals(hydrated, ["log"]);
  } finally {
    cleanup();
  }
});

Deno.test("getLatestRecord: a populated catalog's row reads current attributes, not a stale local body", async () => {
  const { service, hydrated, cleanup } = setupHydrationTest([
    { name: "a", body: { value: 1, appended: true }, staleLocal: staleBody },
  ]);
  try {
    const record = await service.getLatestRecord("ingest", "a");
    assertEquals(record?.attributes, { value: 1, appended: true });
    assertEquals(hydrated, ["a"]);
  } finally {
    cleanup();
  }
});

Deno.test("getLatestRecord: a populated catalog's row downloads a body that is not local", async () => {
  const { service, hydrated, cleanup } = setupHydrationTest([
    { name: "a", body: { value: 7 } },
  ]);
  try {
    const record = await service.getLatestRecord("ingest", "a");
    assertEquals(record?.attributes, { value: 7 });
    assertEquals(hydrated, ["a"]);
  } finally {
    cleanup();
  }
});

Deno.test("getLatestRecord: a failed download still returns the record", async () => {
  const dir = Deno.makeTempDirSync({ prefix: "swamp-latest-hydrate-throw-" });
  const catalog = new CatalogStore(join(dir, ".swamp", "data", "_catalog.db"));
  catalog.markPopulated();
  const dataRepo = new FileSystemUnifiedDataRepository(
    dir,
    undefined,
    catalog,
    undefined,
    () => Promise.reject(new Error("remote unreachable")),
  );
  catalog.upsert(makeRow({ data_name: "a", spec_name: "result" }));
  try {
    const record = await new DataQueryService(catalog, dataRepo)
      .getLatestRecord("ingest", "a");
    assertEquals(record?.name, "a");
    assertEquals(record?.attributes, {});
  } finally {
    catalog.close();
    Deno.removeSync(dir, { recursive: true });
  }
});

Deno.test("DataQueryService behavior(): matches exactly what model() matches", async () => {
  using t = setupModelTest();
  const { catalog, query } = t;
  for (
    const [modelForm, behaviorForm] of [
      ['model("ingest")', 'behavior("ingest")'],
      [`model("${NEW_ID}")`, `behavior("${NEW_ID}")`],
      [
        'model("ingest") && name == "my-data"',
        'behavior("ingest") && name == "my-data"',
      ],
      ['!model("ingest")', '!behavior("ingest")'],
    ]
  ) {
    const expected = await query(modelForm) as DataRecord[];
    const actual = await query(behaviorForm) as DataRecord[];
    assertEquals(actual, expected, behaviorForm);
  }
  catalog.close();
});

Deno.test("DataQueryService behavior(): shares model()'s resolver, once per distinct reference", async () => {
  using t = setupModelTest();
  const { catalog, query, lookups } = t;
  await query('model("ingest") && behavior("ingest")');
  assertEquals(lookups, ["ingest"]);
  await assertRejects(
    () => query('behavior("missing")'),
    UserError,
    "Model not found: missing",
  );
  catalog.close();
});

Deno.test("DataQueryService behaviorName: filters and projects as modelName, and never appears in a record", async () => {
  using t = setupModelTest();
  const { catalog, query } = t;
  catalog.upsert(
    makeRow({ model_id: OLD_ID, id: "o", data_name: "o", model_name: "other" }),
  );
  const byModel = await query('modelName == "ingest"') as DataRecord[];
  const byBehavior = await query('behaviorName == "ingest"') as DataRecord[];
  assertEquals(byBehavior, byModel);
  assertEquals(byBehavior.length, 2);
  for (const record of byBehavior) {
    assertEquals(Object.keys(record).includes("behaviorName"), false);
    assertEquals(JSON.stringify(record).includes("behaviorName"), false);
  }
  assertEquals(
    await query('name == "my-data"', { select: "behaviorName" }),
    await query('name == "my-data"', { select: "modelName" }),
  );
  catalog.close();
});

Deno.test("DataQueryService behavior(): refusals name the function as typed", async () => {
  using t = setupModelTest();
  const { catalog, service, query } = t;
  await assertRejects(
    () => service.query('behavior("ingest")'),
    UserError,
    "behavior() is only available in swamp data query",
  );
  assertThrows(
    () => service.querySync('behavior("ingest")'),
    UserError,
    "behavior() is only available in swamp data query",
  );
  await assertRejects(
    () => service.query('model("ingest")'),
    UserError,
    "model() is only available in swamp data query; here, match the model",
  );
  for (const select of ['behavior("ingest")', "behavior(name)"]) {
    await assertRejects(
      () => query('name == "my-data"', { select }),
      UserError,
      "behavior() can only be used in the query predicate, not in --select",
    );
  }
  await assertRejects(
    () => query('name == "my-data"', { select: 'model("ingest")' }),
    UserError,
    "model() can only be used in the query predicate, not in --select",
  );
  await assertRejects(
    () => query("behavior(name)"),
    UserError,
    'behavior() takes one behavior name or definition id as a string literal, e.g. behavior("my-behavior")',
  );
  catalog.close();
});

Deno.test("DataQueryService behavior(): pushes down to SQL as model() and behaviorName as modelName", async () => {
  using t = setupModelTest();
  const { catalog, query } = t;
  const filters = recordedFilters(catalog);
  await query('model("ingest")');
  await query('behavior("ingest")');
  await query('modelName == "ingest"');
  await query('behaviorName == "ingest"');
  assertEquals(filters.length, 4);
  assertEquals(filters[1], filters[0]);
  assertStringIncludes(filters[0], "model_id = ?");
  assertEquals(filters[3], filters[2]);
  assertStringIncludes(filters[2], "model_name = ?");
  catalog.close();
});

function soloReadingFetcher(
  read: (namespace: string, relPath: string) => Promise<Uint8Array | null>,
): ForeignContentFetcher {
  return Object.assign(read, { readsSoloNamespace: true });
}

function unreadableError(): UserError {
  return new UserError(
    "record unreadable",
    "datastore_v3_record_unreadable",
  );
}

Deno.test("getLatestRecord: a solo row read from a namespaced checkout is fetched through a fetcher that reads the solo namespace (swamp-club#3691)", async () => {
  const fetchCalls: Array<{ namespace: string; relPath: string }> = [];
  using t = setupForeignTest(
    soloReadingFetcher((namespace, relPath) => {
      fetchCalls.push({ namespace, relPath });
      return Promise.resolve(jsonBytes({ who: "solo" }));
    }),
    "alpha",
  );
  const { catalog, service } = t;
  const row = foreignRow({ namespace: "" });
  catalog.upsert(row);

  const record = await service.getLatestRecord("scanner", "results", "");

  assertEquals(record?.attributes, { who: "solo" });
  assertEquals(fetchCalls, [{
    namespace: "",
    relPath:
      `data/${row.type_normalized}/${row.model_id}/results/${row.version}/raw`,
  }]);

  catalog.close();
});

Deno.test("getLatestRecord: a solo row is never fetched through a fetcher that does not read the solo namespace (v2 sync fetchers)", async () => {
  let fetched = 0;
  using t = setupForeignTest(() => {
    fetched++;
    return Promise.resolve(jsonBytes({ who: "remote" }));
  }, "alpha");
  const { catalog, service } = t;
  catalog.upsert(foreignRow({ namespace: "" }));

  await service.getLatestRecord("scanner", "results", "");
  await service.query('ns == ""', { loadAttributes: true });
  await service.query('ns == ""', { select: "content" });

  assertEquals(fetched, 0);

  catalog.close();
});

Deno.test("getLatestRecord and query: an unreadable foreign record fails the read instead of reading as empty (swamp-club#3691)", async () => {
  using t = setupForeignTest(
    soloReadingFetcher(() => Promise.reject(unreadableError())),
    "alpha",
  );
  const { catalog, service } = t;
  catalog.upsert(foreignRow({ namespace: "beta" }));

  const refused = async (read: () => Promise<unknown>) => {
    const error = await assertRejects(read, UserError);
    assertEquals(error.code, "datastore_v3_record_unreadable");
  };
  await refused(() => service.getLatestRecord("scanner", "results", "beta"));
  await refused(() => service.query('ns == "beta"', { loadAttributes: true }));
  await refused(() => service.query('ns == "beta"', { select: "content" }));

  catalog.close();
});

Deno.test("DataQueryService: select content reads a foreign row through the fetcher (swamp-club#3691)", async () => {
  using t = setupForeignTest(
    soloReadingFetcher(() => Promise.resolve(jsonBytes({ who: "beta" }))),
    "alpha",
  );
  const { catalog, service } = t;
  catalog.upsert(foreignRow({ namespace: "beta" }));
  catalog.upsert(foreignRow({
    namespace: "beta",
    data_name: "notes",
    id: "uuid-notes",
    content_type: "text/plain",
  }));

  assertEquals(
    await service.query('ns == "beta" && name == "results"', {
      select: ENCODED_SELECT,
    }),
    [{ content: { who: "beta" }, contentEncoding: "utf-8" }],
  );
  assertEquals(
    await service.query('ns == "beta" && name == "notes"', {
      select: ENCODED_SELECT,
    }),
    [{ content: '{"who":"beta"}', contentEncoding: "utf-8" }],
  );

  catalog.close();
});

Deno.test("DataQueryService: a foreign row's missing body leaves select content null and the row in the results (swamp-club#3691)", async () => {
  let calls = 0;
  using t = setupForeignTest(
    soloReadingFetcher(() => {
      calls++;
      return Promise.resolve(null);
    }),
    "alpha",
  );
  const { catalog, service } = t;
  catalog.upsert(foreignRow({ namespace: "beta" }));

  assertEquals(
    await service.query('ns == "beta"', { select: ENCODED_SELECT }),
    [{ content: null, contentEncoding: null }],
  );
  const records = await service.query('ns == "beta"', {
    loadAttributes: true,
  }) as DataRecord[];
  assertEquals(records.map((r) => r.attributes), [{}]);
  assert(calls <= 3, `fetched ${calls} times`);

  catalog.close();
});

Deno.test("DataQueryService: select content never fetches a foreign body through a v2 sync fetcher (swamp-club#3691)", async () => {
  let calls = 0;
  using t = setupForeignTest(() => {
    calls++;
    return Promise.resolve(new TextEncoder().encode("beta notes"));
  }, "alpha");
  const { catalog, service } = t;
  catalog.upsert(foreignRow({
    namespace: "beta",
    data_name: "notes",
    id: "uuid-notes",
    content_type: "text/plain",
  }));

  assertEquals(
    await service.query('ns == "beta"', { select: ENCODED_SELECT }),
    [{ content: null, contentEncoding: null }],
  );
  assertEquals(calls, 0);

  catalog.close();
});

/**
 * a write-through repository whose delete-kind method writes deletion markers,
 * plus a way to rebuild a fresh catalog from the same files
 */
function setupDeletionTest() {
  const dir = Deno.makeTempDirSync({ prefix: "swamp-query-deletion-" });
  const catalog = new CatalogStore(join(dir, ".swamp", "data", "_catalog.db"));
  catalog.markPopulated();
  const dataRepo = new FileSystemUnifiedDataRepository(dir, undefined, catalog);
  const type = ModelType.create("test/model");
  const modelId = crypto.randomUUID();
  const save = async (name: string) => {
    const existing = await dataRepo.findByName(type, modelId, name);
    const data = existing ?? Data.create({
      name,
      contentType: "application/json",
      lifetime: "infinite",
      garbageCollection: 10,
      tags: { type: "resource", specName: name, modelName: "ingest" },
      ownerDefinition: { ownerType: "model-method", ownerRef: "test" },
    });
    await dataRepo.save(
      type,
      modelId,
      data,
      new TextEncoder().encode(JSON.stringify({ name })),
    );
  };
  const tombstone = async (name: string) => {
    const latest = await dataRepo.findByName(type, modelId, name);
    await dataRepo.save(
      type,
      modelId,
      latest!.withDeletionMarker({ version: latest!.version + 1 }),
      new TextEncoder().encode(JSON.stringify({ deletedAt: "now" })),
    );
  };
  const rename = (from: string, to: string) =>
    dataRepo.rename(type, modelId, from, to);
  const fresh = () => {
    const rebuilt = new CatalogStore(
      join(dir, `rebuilt-${crypto.randomUUID()}.db`),
    );
    const repo = new FileSystemUnifiedDataRepository(dir, undefined, rebuilt);
    return { rebuilt, service: new DataQueryService(rebuilt, repo) };
  };
  const cleanup = () => Deno.removeSync(dir, { recursive: true });
  return { catalog, type, modelId, save, tombstone, rename, fresh, cleanup };
}

const rowsOf = (catalog: CatalogStore) =>
  [...catalog.iterate()]
    .map((r) => `${r.data_name}@${r.version}:${r.is_latest}${r.is_step_latest}`)
    .sort();

Deno.test("DataQueryService backfill: indexes a deletion marker as its name's latest row, as write-through does, async and sync (swamp-club#3698)", async () => {
  for (const sync of [false, true]) {
    const t = setupDeletionTest();
    const { rebuilt, service } = t.fresh();
    try {
      await t.save("r");
      await t.save("r");
      await t.tombstone("r");
      await t.save("other");

      const results = sync
        ? service.querySync('name == "r"') as DataRecord[]
        : await service.query('name == "r"') as DataRecord[];

      assertEquals(results.map((r) => r.version), [3]);
      assertEquals(rowsOf(rebuilt), rowsOf(t.catalog));
      assert(rowsOf(rebuilt).includes("r@3:11"), "the marker is latest");
      assert(rowsOf(rebuilt).includes("r@1:00"), "its history is indexed");
    } finally {
      rebuilt.close();
      t.catalog.close();
      t.cleanup();
    }
  }
});

Deno.test("DataQueryService backfill: indexes a renamed name's target that was later deleted, async and sync (swamp-club#3698)", async () => {
  for (const sync of [false, true]) {
    const t = setupDeletionTest();
    const { rebuilt, service } = t.fresh();
    try {
      await t.save("gamma");
      await t.rename("gamma", "gamma2");
      await t.tombstone("gamma2");

      const results = sync
        ? service.querySync('name == "gamma"') as DataRecord[]
        : await service.query('name == "gamma"') as DataRecord[];

      assertEquals(results.map((r) => r.name), ["gamma2"]);
      assertEquals(rowsOf(rebuilt), rowsOf(t.catalog));
      assertEquals(
        rebuilt.findRenameTarget("", t.type.normalized, t.modelId, "gamma"),
        "gamma2",
      );
    } finally {
      rebuilt.close();
      t.catalog.close();
      t.cleanup();
    }
  }
});

Deno.test("getLatestRecord: a scoped backfill returns a deleted resource's final state (swamp-club#3698)", async () => {
  const t = setupDeletionTest();
  const { rebuilt, service } = t.fresh();
  try {
    await t.save("r");
    await t.tombstone("r");

    const record = await service.getLatestRecord("ingest", "r");

    assertEquals(record?.version, 2);
    assertEquals(record?.attributes, { deletedAt: "now" });
    assertEquals(rebuilt.isPopulated(), false, "only the one name is indexed");
  } finally {
    rebuilt.close();
    t.catalog.close();
    t.cleanup();
  }
});

Deno.test("getLatestRecord: an unpopulated row behind a deletion marker another repository wrote yields to the marker (swamp-club#3698)", async () => {
  const t = setupDeletionTest();
  // This repository's catalog learns v1 by write-through; another
  // repository sharing the files then deletes the resource.
  const { rebuilt: own, service } = t.fresh();
  try {
    await t.save("r");
    await service.getLatestRecord("ingest", "r");
    assertEquals(own.findLatestRow("ingest", "r")?.version, 1);
    await t.tombstone("r");
    own.invalidate();

    const record = await service.getLatestRecord("ingest", "r");

    assertEquals(record?.version, 2, "not the stale active version");
    assertEquals(own.findLatestRow("ingest", "r")?.version, 2);
  } finally {
    own.close();
    t.catalog.close();
    t.cleanup();
  }
});

function fakeView(
  refuses: (expression: string) => boolean = () => false,
  options: {
    ownNamespace?: string;
    asStored?: (record: DataRecord) => boolean;
  } = {},
): {
  view: QueryView;
  seen: { environments: number; records: DataRecord[]; projections: string[] };
} {
  const ownNamespace = options.ownNamespace ?? "";
  const asStored = options.asStored ?? (() => false);
  const seen = {
    environments: 0,
    records: [] as DataRecord[],
    projections: [] as string[],
  };
  const refusal = (expression: string) =>
    new QueryViewRefusal(
      SECRET_OPERATION_UNSUPPORTED,
      "the fake view's refusal",
      expression,
    );
  const view: QueryView = {
    environment(base) {
      seen.environments++;
      return base.clone().registerFunction("viewed(): bool", () => true);
    },
    record(record) {
      seen.records.push(record);
      if (record.namespace !== ownNamespace || asStored(record)) return record;
      return { ...record, attributes: { ...record.attributes, viewed: true } };
    },
    predicate(expression, program, ctx) {
      let result: unknown;
      try {
        result = program(ctx);
      } catch (error) {
        if (refuses(expression)) throw refusal(expression);
        throw error;
      }
      if (refuses(expression)) throw refusal(expression);
      return result;
    },
    projection(expression, program, ctx) {
      seen.projections.push(expression);
      let result: unknown;
      try {
        result = program(ctx);
      } catch (error) {
        if (refuses(expression)) throw refusal(expression);
        throw error;
      }
      if (refuses(expression)) throw refusal(expression);
      return { projected: result };
    },
  };
  return { view, seen };
}

function writeContent(
  dir: string,
  dataName: string,
  id: string,
  contentType: string,
  bytes: Uint8Array,
): void {
  const dataDir = join(
    dir,
    ".swamp",
    "data",
    "test-model",
    "model-001",
    dataName,
    "1",
  );
  ensureDirSync(dataDir);
  Deno.writeFileSync(join(dataDir, "raw"), bytes);
  Deno.writeTextFileSync(
    join(dataDir, "metadata.yaml"),
    stringifyYaml({
      name: dataName,
      id,
      version: 1,
      contentType,
      lifetime: "infinite",
      garbageCollection: 10,
      streaming: false,
      tags: { type: "resource", specName: "result", modelName: "ingest" },
      ownerDefinition: { ownerType: "model-method", ownerRef: "test" },
      createdAt: "2026-01-01T00:00:00.000Z",
    }),
  );
  Deno.writeTextFileSync(
    join(dir, ".swamp", "data", "test-model", "model-001", dataName, "latest"),
    "1",
  );
}

function setupWithContent(
  items: Array<
    {
      name: string;
      contentType: string;
      bytes: Uint8Array;
      namespace?: string;
    }
  >,
  options: { namespace?: string } = {},
): { catalog: CatalogStore; service: DataQueryService } & Disposable {
  const dir = Deno.makeTempDirSync({ prefix: "swamp-query-view-" });
  const catalog = new CatalogStore(join(dir, ".swamp", "data", "_catalog.db"));
  catalog.markPopulated();
  for (const item of items) {
    const id = crypto.randomUUID();
    writeContent(dir, item.name, id, item.contentType, item.bytes);
    catalog.upsert(makeRow({
      namespace: item.namespace ?? "",
      data_name: item.name,
      id,
      content_type: item.contentType,
      size: item.bytes.length,
    }));
  }
  const dataRepo = new FileSystemUnifiedDataRepository(
    dir,
    undefined,
    catalog,
    undefined,
    undefined,
    options.namespace === undefined
      ? undefined
      : createNamespace(options.namespace),
  );
  return {
    catalog,
    service: new DataQueryService(catalog, dataRepo),
    ...cleanupOnDispose(catalog, dir),
  };
}

const text = (value: string) => new TextEncoder().encode(value);

Deno.test("DataQueryService: a view's environment evaluates the predicate and the projection, including a history-opening predicate, latestPerStep and the latestRun and model clones", async () => {
  using t = setupTest();
  const { catalog, service } = t;
  catalog.upsert(makeRow({ workflow_run_id: "run-1" }));
  const { view, seen } = fakeView();
  const count = (results: unknown) => (results as unknown[]).length;
  // viewed() exists only in the view's environment: without the view the
  // predicate fails its type check.
  assertEquals(
    count(service.querySync('viewed() && modelName == "ingest"', { view })),
    1,
  );
  assertThrows(
    () => service.querySync('viewed() && modelName == "ingest"'),
    UserError,
    "'viewed()'",
  );
  // The history-opening and latestPerStep programs are the first parse.
  assertEquals(
    count(service.querySync("viewed() && version >= 1", { view })),
    1,
  );
  assertEquals(
    count(
      service.querySync('viewed() && modelName == "ingest"', {
        view,
        latestPerStep: true,
      }),
    ),
    1,
  );
  // The latestRun and model() clones derive from the view's environment.
  assertEquals(
    count(
      await service.query('viewed() && workflowRunId == latestRun("wf")', {
        view,
        latestRunResolver: () => Promise.resolve("run-1"),
      }),
    ),
    1,
  );
  assertEquals(
    count(
      await service.query('viewed() && model("ingest")', {
        view,
        modelResolver: () =>
          Promise.resolve({ modelType: "test-model", modelId: "model-001" }),
      }),
    ),
    1,
  );
  assertEquals(
    service.querySync('modelName == "ingest"', { view, select: "viewed()" }),
    [{ projected: true }],
  );
  assertEquals(
    await service.query('workflowRunId == latestRun("wf")', {
      view,
      select: "viewed()",
      latestRunResolver: () => Promise.resolve("run-1"),
    }),
    [{ projected: true }],
  );
  assert(seen.environments >= 7);
  catalog.close();
});

Deno.test("DataQueryService: a view sees the record at most once for the predicate and once for the projection, only when attributes or content are read, and records answered without a select or with an empty one stay as stored", () => {
  using t = setupWithContent([
    {
      name: "my-data",
      contentType: "application/json",
      bytes: text('{"kernel":"6.1.0"}'),
    },
  ]);
  const { catalog, service } = t;
  const { view, seen } = fakeView();
  const raw = service.querySync('modelName == "ingest"', {
    view,
  }) as DataRecord[];
  assertEquals(raw.length, 1);
  assertEquals(raw[0].attributes, { kernel: "6.1.0" });
  assertEquals(seen.records.length, 0);

  const matched = service.querySync(
    "attributes.viewed == true && content.viewed == true && attributes.kernel == '6.1.0'",
    { view },
  ) as DataRecord[];
  assertEquals(matched.length, 1);
  assertEquals(matched[0].attributes, { kernel: "6.1.0" });
  assertEquals(seen.records.length, 1);

  assertEquals(
    service.querySync('modelName == "ingest"', {
      view,
      select: "attributes.viewed",
    }),
    [{ projected: true }],
  );
  assertEquals(seen.records.length, 2);
  assertEquals(
    service.querySync('modelName == "ingest"', {
      view,
      select: "content.viewed",
    }),
    [{ projected: true }],
  );
  assertEquals(seen.records.length, 3);
  assertEquals(
    service.querySync('modelName == "ingest"', { view, select: "name" }),
    [{ projected: "my-data" }],
  );
  assertEquals(seen.records.length, 3);
  assertEquals(
    service.querySync("attributes.viewed == true", {
      view,
      select: "[attributes.kernel, content.viewed]",
    }),
    [{ projected: ["6.1.0", true] }],
  );
  assertEquals(seen.records.length, 5);
  assertEquals(seen.projections, [
    "attributes.viewed",
    "content.viewed",
    "name",
    "[attributes.kernel, content.viewed]",
  ]);

  const empty = service.querySync('modelName == "ingest"', {
    view,
    select: "",
  }) as DataRecord[];
  assertEquals(empty[0].attributes, { kernel: "6.1.0" });
  catalog.close();
});

Deno.test("DataQueryService: a refusal the view raises fails the query from the predicate, also beside an absorbed binary-content read, and from the projection, never a skipped row, a violation or a null", async () => {
  using t = setupWithContent([
    {
      name: "my-data",
      contentType: "application/json",
      bytes: text('{"kernel":"6.1.0"}'),
    },
    {
      name: "blob",
      contentType: "application/octet-stream",
      bytes: new Uint8Array([0, 255]),
    },
  ]);
  const { catalog, service } = t;
  const { view } = fakeView((expression) => expression.includes("secret"));
  assertThrows(
    () => service.querySync("attributes.secret == 1", { view }),
    QueryViewRefusal,
  );
  await assertRejects(
    () => service.query("attributes.secret == 1", { view }),
    QueryViewRefusal,
  );
  // The binary row's content read is absorbed and would be a violation; the
  // refusal decides instead.
  assertThrows(
    () =>
      service.querySync('content == "x" || attributes.secret == 1', { view }),
    QueryViewRefusal,
  );
  assertThrows(
    () =>
      service.querySync('name == "my-data"', {
        view,
        select: "attributes.secret",
      }),
    QueryViewRefusal,
  );
  await assertRejects(
    () =>
      service.query('name == "my-data"', { view, select: "attributes.secret" }),
    QueryViewRefusal,
  );
  // without a view the same predicate skips the rows and the projection answers
  // null
  assertEquals(
    (service.querySync("attributes.secret == 1") as DataRecord[]).length,
    0,
  );
  assertEquals(
    service.querySync('name == "my-data"', { select: "attributes.secret" }),
    [null],
  );
  catalog.close();
});

Deno.test("DataQueryService: under a view a content projection on a JSON record reads the viewed attributes on the sync and async paths, with a charset parameter too, while text and binary content stay as projected", async () => {
  using t = setupWithContent([
    { name: "plain", contentType: "application/json", bytes: text('{"a":1}') },
    {
      name: "charset",
      contentType: "application/json; charset=utf-8",
      bytes: text('{"b":2}'),
    },
    { name: "text", contentType: "text/plain", bytes: text("hello") },
    {
      name: "blob",
      contentType: "application/octet-stream",
      bytes: new Uint8Array([0, 255]),
    },
  ]);
  const { catalog, service } = t;
  const { view } = fakeView();
  const expected: Record<string, unknown> = {
    plain: { a: 1, viewed: true },
    charset: { b: 2, viewed: true },
    text: "hello",
    blob: "AP8=",
  };
  for (const [name, content] of Object.entries(expected)) {
    assertEquals(
      service.querySync(`name == "${name}"`, { view, select: "content" }),
      [{ projected: content }],
      `sync ${name}`,
    );
    assertEquals(
      await service.query(`name == "${name}"`, { view, select: "content" }),
      [{ projected: content }],
      `async ${name}`,
    );
  }
  assertEquals(
    (service.querySync(
      'contentType != "application/octet-stream" && content.viewed == true',
      { view },
    ) as DataRecord[]).map((r) => r.name).sort(),
    ["charset", "plain"],
  );
  // the raw path answers parsed attributes for the strict JSON type and the
  // JSON text for the parametrized one
  assertEquals(service.querySync('name == "plain"', { select: "content" }), [{
    a: 1,
  }]);
  assertEquals(service.querySync('name == "charset"', { select: "content" }), [
    '{"b":2}',
  ]);
  assertEquals(
    await service.query('name == "charset"', { select: "content" }),
    ['{"b":2}'],
  );
  catalog.close();
});

Deno.test("DataQueryService: under a view a foreign-namespace JSON record the view answers as stored keeps today's projected content, null where its bytes are not on this host", async () => {
  using t = setupForeignTest(() =>
    Promise.resolve(jsonBytes({ content: "security" }))
  );
  const { catalog, service } = t;
  catalog.upsert(foreignRow());
  const { view, seen } = fakeView();
  assertEquals(service.querySync('ns == "security"', { select: "content" }), [
    null,
  ]);
  assertEquals(
    service.querySync('ns == "security"', { view, select: "content" }),
    [{ projected: null }],
  );
  assertEquals(
    await service.query('ns == "security"', { view, select: "content" }),
    [{ projected: null }],
  );
  // In a predicate the foreign record's content is its unloaded attributes,
  // as on the raw path: the view changes no answer.
  for (
    const predicate of [
      'ns == "security" && content == null',
      'ns == "security" && size(content) == 0',
    ]
  ) {
    assertEquals(
      (service.querySync(predicate, { view }) as DataRecord[]).length,
      (service.querySync(predicate) as DataRecord[]).length,
      predicate,
    );
  }
  assertEquals(
    (service.querySync('ns == "security" && size(content) == 0', {
      view,
    }) as DataRecord[]).length,
    1,
  );
  assert(seen.records.length > 0);
  for (const record of [...seen.records]) {
    assertEquals(record.namespace, "security");
    assertStrictEquals(view.record(record), record);
  }
  catalog.close();
});

const CHARSET_JSON = "application/json; charset=utf-8";

async function assertReadsAsStored(
  service: DataQueryService,
  view: QueryView,
  name: string,
  predicates: string[],
): Promise<void> {
  const select = `name == "${name}"`;
  const raw = service.querySync(select, { select: "content" });
  assertEquals(
    service.querySync(select, { view, select: "content" }),
    raw.map((content) => ({ projected: content })),
    `sync ${name}`,
  );
  assertEquals(
    await service.query(select, { view, select: "content" }),
    (await service.query(select, { select: "content" })).map((content) => ({
      projected: content,
    })),
    `async ${name}`,
  );
  for (const predicate of predicates) {
    const expression = `${select} && ${predicate}`;
    assertEquals(
      (service.querySync(expression, { view }) as DataRecord[]).length,
      (service.querySync(expression) as DataRecord[]).length,
      expression,
    );
  }
}

Deno.test("DataQueryService: under a view a legacy row stamped with the empty namespace in a namespaced repository, which the view answers as stored, keeps its JSON text and its raw predicate answers, while the repository's own row reads the viewed attributes", async () => {
  using t = setupWithContent([
    {
      name: "legacy",
      contentType: CHARSET_JSON,
      bytes: text('{"k":1}'),
      namespace: "",
    },
    {
      name: "own",
      contentType: CHARSET_JSON,
      bytes: text('{"k":1}'),
      namespace: "infra",
    },
  ], { namespace: "infra" });
  const { catalog, service } = t;
  const { view } = fakeView(undefined, { ownNamespace: "infra" });
  assertEquals(service.querySync('name == "legacy"', { select: "content" }), [
    '{"k":1}',
  ]);
  await assertReadsAsStored(service, view, "legacy", [
    "content.k == 1",
    "type(content) == string",
    "attributes.viewed == true",
  ]);
  assertEquals(
    service.querySync('name == "legacy"', { view, select: "attributes" }),
    [{ projected: { k: 1 } }],
  );
  assertEquals(
    service.querySync('name == "own"', { view, select: "content" }),
    [{ projected: { k: 1, viewed: true } }],
  );
  assertEquals(
    await service.query('name == "own"', { view, select: "content" }),
    [{ projected: { k: 1, viewed: true } }],
  );
  assertEquals(
    (service.querySync("content.viewed == true", { view }) as DataRecord[])
      .map((r) => r.name),
    ["own"],
  );
  catalog.close();
});

Deno.test("DataQueryService: under a view an own-namespace record the view answers as stored, as the adapter answers an untagged one, keeps its JSON text and its raw predicate answers, while an adapted sibling reads the viewed attributes", async () => {
  using t = setupWithContent([
    { name: "untagged", contentType: CHARSET_JSON, bytes: text('{"k":2}') },
    { name: "tagged", contentType: CHARSET_JSON, bytes: text('{"k":2}') },
  ]);
  const { catalog, service } = t;
  const { view } = fakeView(undefined, {
    asStored: (record) => record.name === "untagged",
  });
  assertEquals(
    service.querySync('name == "untagged"', { select: "content" }),
    ['{"k":2}'],
  );
  await assertReadsAsStored(service, view, "untagged", [
    "content.k == 2",
    "type(content) == string",
    "attributes.viewed == true",
  ]);
  assertEquals(
    service.querySync('name == "tagged"', { view, select: "content" }),
    [{ projected: { k: 2, viewed: true } }],
  );
  assertEquals(
    await service.query('name == "tagged"', { view, select: "content" }),
    [{ projected: { k: 2, viewed: true } }],
  );
  assertEquals(
    (service.querySync("content.viewed == true", { view }) as DataRecord[])
      .map((r) => r.name),
    ["tagged"],
  );
  catalog.close();
});

Deno.test("DataQueryService: under a view a parametrized JSON record whose body does not parse keeps its text when the view answers it as stored, and the empty attributes the view holds when the view adapted it", async () => {
  using t = setupWithContent([
    { name: "stored", contentType: CHARSET_JSON, bytes: text("not json") },
    { name: "adapted", contentType: CHARSET_JSON, bytes: text("not json") },
  ]);
  const { catalog, service } = t;
  const { view } = fakeView(undefined, {
    asStored: (record) => record.name === "stored",
  });
  assertEquals(service.querySync('name == "stored"', { select: "content" }), [
    "not json",
  ]);
  await assertReadsAsStored(service, view, "stored", [
    "type(content) == string",
    'content == "not json"',
  ]);
  // The fake's mark is all the adapted view's attributes hold: the body
  // parsed to none.
  assertEquals(
    service.querySync('name == "adapted"', { view, select: "content" }),
    [{ projected: { viewed: true } }],
  );
  assertEquals(
    await service.query('name == "adapted"', { view, select: "content" }),
    [{ projected: { viewed: true } }],
  );
  for (
    const [predicate, count] of [
      ["type(content) == map", 1],
      ["type(content) == string", 0],
    ] as const
  ) {
    assertEquals(
      (service.querySync(`name == "adapted" && ${predicate}`, {
        view,
      }) as DataRecord[]).length,
      count,
      predicate,
    );
  }
  catalog.close();
});

Deno.test("DataQueryService: under a view reading a text record's content in a predicate or a projection does not consult the view", async () => {
  using t = setupWithContent([
    { name: "notes", contentType: "text/plain", bytes: text("hello") },
  ]);
  const { catalog, service } = t;
  const { view, seen } = fakeView();
  assertEquals(
    (service.querySync('content.contains("hello")', { view }) as DataRecord[])
      .map((r) => r.name),
    ["notes"],
  );
  assertEquals(
    service.querySync('name == "notes"', { view, select: "content" }),
    [{ projected: "hello" }],
  );
  assertEquals(
    await service.query('name == "notes"', { view, select: "content" }),
    [{ projected: "hello" }],
  );
  assertEquals(seen.records.length, 0);
  catalog.close();
});

function sessionRow(
  name: string,
  tags: Record<string, string>,
  overrides: Partial<CatalogRow> = {},
): CatalogRow {
  return makeRow({
    data_name: name,
    id: crypto.randomUUID(),
    tags: JSON.stringify({ type: "resource", ...tags }),
    ...overrides,
  });
}

async function pageNames(
  service: DataQueryService,
  predicate: string,
  options: DataQueryOptions,
): Promise<{ names: string[]; last?: QueryCursorPosition }> {
  const page = await service.queryPage(predicate, {
    ...options,
    select: "name",
  });
  return { names: page.results as string[], last: page.last };
}

Deno.test("DataQueryService.queryPage: sorts by a tag as a string, a missing tag as empty, ties by identity (swamp-club#4177)", async () => {
  using t = setupTest();
  const { catalog, service } = t;
  catalog.upsert(sessionRow("b", { startedAt: "2026-10-02T00:00:00.000Z" }));
  catalog.upsert(sessionRow("a", { startedAt: "2026-10-02T00:00:00.000Z" }));
  catalog.upsert(sessionRow("old", { startedAt: "2026-09-01T00:00:00.000Z" }));
  catalog.upsert(sessionRow("untagged", {}));
  catalog.upsert(sessionRow("new", { startedAt: "2026-10-30T00:00:00.000Z" }));

  const desc = await pageNames(service, "true", {
    sort: createQuerySort("tags.startedAt", "desc"),
  });
  assertEquals(desc.names, ["new", "b", "a", "old", "untagged"]);
  const asc = await pageNames(service, "true", {
    sort: createQuerySort("tags.startedAt", "asc"),
  });
  assertEquals(asc.names, ["untagged", "old", "a", "b", "new"]);
});

Deno.test("DataQueryService.queryPage: createdAt orders milliseconds within one second (swamp-club#4177)", async () => {
  using t = setupTest();
  const { catalog, service } = t;
  catalog.upsert(
    sessionRow("later", {}, { created_at: "2026-10-30T10:00:05.900Z" }),
  );
  catalog.upsert(
    sessionRow("earlier", {}, { created_at: "2026-10-30T10:00:05.100Z" }),
  );
  catalog.upsert(
    sessionRow("first", {}, { created_at: "2026-10-30T10:00:04.999Z" }),
  );

  const { names } = await pageNames(service, "true", {
    sort: createQuerySort("createdAt", "asc"),
  });
  assertEquals(names, ["first", "earlier", "later"]);
});

Deno.test("DataQueryService.queryPage: keyset pages neither skip nor repeat a row across a write (swamp-club#4177)", async () => {
  using t = setupTest();
  const { catalog, service } = t;
  for (let i = 0; i < 7; i++) {
    catalog.upsert(
      sessionRow(`s${i}`, { startedAt: `2026-10-0${i + 1}T00:00:00.000Z` }),
    );
  }
  const sort = createQuerySort("tags.startedAt", "desc");

  const first = await pageNames(service, "true", { sort, limit: 3 });
  assertEquals(first.names, ["s6", "s5", "s4"]);
  catalog.upsert(
    sessionRow("newest", { startedAt: "2026-10-31T00:00:00.000Z" }),
  );
  catalog.upsert(
    sessionRow("oldest", { startedAt: "2026-09-01T00:00:00.000Z" }),
  );
  const second = await pageNames(service, "true", {
    sort,
    limit: 3,
    after: first.last,
  });
  assertEquals(second.names, ["s3", "s2", "s1"]);
  const third = await pageNames(service, "true", {
    sort,
    limit: 3,
    after: second.last,
  });
  assertEquals(third.names, ["s0", "oldest"]);
});

Deno.test("DataQueryService.queryPage: include applies before the limit and the cursor is a readable row (swamp-club#4177)", async () => {
  using t = setupTest();
  const { catalog, service } = t;
  for (let i = 0; i < 6; i++) {
    catalog.upsert(sessionRow(`s${i}`, { startedAt: `2026-10-0${i + 1}` }, {
      model_name: i % 2 === 0 ? "hidden" : "ingest",
    }));
  }
  const include = (record: DataRecord) =>
    Promise.resolve(record.modelName !== "hidden");
  const sort = createQuerySort("tags.startedAt", "desc");

  const first = await pageNames(service, "true", { sort, limit: 2, include });
  assertEquals(first.names, ["s5", "s3"]);
  assertEquals(first.last?.id[3], "s3");
  const second = await pageNames(service, "true", {
    sort,
    limit: 2,
    include,
    after: first.last,
  });
  assertEquals(second.names, ["s1"]);
});

Deno.test("DataQueryService.queryPage: a forged position naming an unreadable row returns only readable rows (swamp-club#4177)", async () => {
  using t = setupTest();
  const { catalog, service } = t;
  catalog.upsert(sessionRow("visible", { startedAt: "2026-10-01" }));
  catalog.upsert(
    sessionRow("secret", { startedAt: "2026-10-02" }, {
      model_name: "hidden",
    }),
  );
  catalog.upsert(
    sessionRow("secret-older", { startedAt: "2026-09-01" }, {
      model_name: "hidden",
    }),
  );
  const include = (record: DataRecord) =>
    Promise.resolve(record.modelName !== "hidden");

  const { names } = await pageNames(service, "true", {
    sort: createQuerySort("tags.startedAt", "desc"),
    include,
    after: {
      key: "2026-10-02",
      id: ["", "test-model", "model-001", "secret", 1],
    },
  });
  assertEquals(names, ["visible"]);
});

Deno.test("DataQueryService.queryPage: a position without a sort is refused (swamp-club#4177)", async () => {
  using t = setupTest();
  const { service } = t;
  await assertRejects(
    () =>
      service.queryPage("true", {
        after: { key: "", id: ["", "t", "m", "n", 1] },
      }),
    UserError,
    "needs the sort",
  );
});

Deno.test("DataQueryService.queryPage: a tags-only sort and select read no body (swamp-club#4177)", async () => {
  using t = setupLazyTest([
    { name: "a", specName: "session", body: { v: 1 } },
    { name: "b", specName: "session", body: { v: 2 } },
  ]);
  const { catalog, service, dataRepo } = t;
  for (const row of [...catalog.iterate()]) {
    catalog.upsert({
      ...row,
      data_type: "agent-session",
      tags: JSON.stringify({ type: "agent-session", startedAt: row.data_name }),
    });
  }
  dataRepo.unreadable.add("a");
  dataRepo.unreadable.add("b");

  const page = await service.queryPage('tags.type == "agent-session"', {
    select: "tags.startedAt",
    sort: createQuerySort("tags.startedAt", "desc"),
    limit: 10,
  });

  assertEquals(page.results, ["b", "a"]);
  assertEquals(dataRepo.reads.get("a"), undefined);
  assertEquals(dataRepo.reads.get("b"), undefined);
});

Deno.test("DataQueryService: a type tag equality pushes down to data_type and matches CEL alone (swamp-club#4177)", () => {
  using t = setupTest();
  const { catalog, service } = t;
  catalog.upsert(sessionRow("session", { type: "agent-session" }, {
    data_type: "agent-session",
  }));
  catalog.upsert(sessionRow("other", { type: "resource" }));
  catalog.upsert(sessionRow("untyped", {}, { data_type: "", tags: "{}" }));
  const names = (predicate: string) =>
    (service.querySync(predicate, { select: "name" }) as string[]).sort();

  for (
    const pushed of [
      'tags.type == "agent-session"',
      'tags["type"] == "agent-session"',
      '"agent-session" == tags.type',
      'dataType == "agent-session"',
    ]
  ) {
    assertEquals(names(pushed), names('!(tags.type != "agent-session")'));
    assertEquals(names(pushed), ["session"]);
  }
  // A row whose column disagrees with its tag shows the pushdown runs in SQL.
  catalog.upsert(sessionRow("drifted", { type: "agent-session" }, {
    data_type: "",
  }));
  assertEquals(names('tags.type == "agent-session"'), ["session"]);
});

function writeTypeData(
  dir: string,
  type: string,
  names: number,
  versions: number,
  modelName = "ingest",
): void {
  for (let n = 0; n < names; n++) {
    const nameDir = join(dir, ".swamp", "data", type, "model-001", `d-${n}`);
    for (let version = 1; version <= versions; version++) {
      const versionDir = join(nameDir, String(version));
      ensureDirSync(versionDir);
      Deno.writeTextFileSync(join(versionDir, "raw"), "{}");
      Deno.writeTextFileSync(
        join(versionDir, "metadata.yaml"),
        stringifyYaml({
          name: `d-${n}`,
          id: crypto.randomUUID(),
          version,
          contentType: "application/json",
          lifetime: "infinite",
          garbageCollection: 10,
          streaming: false,
          tags: { type: "resource", specName: "result", modelName },
          ownerDefinition: { ownerType: "model-method", ownerRef: "test" },
          createdAt: "2026-01-01T00:00:00.000Z",
        }),
      );
    }
    Deno.writeTextFileSync(join(nameDir, "latest"), String(versions));
  }
}

function latestVersions(catalog: CatalogStore, type: string): string[] {
  return [...catalog.iterate()]
    .filter((row) => row.type_normalized === type && row.is_latest === 1)
    .map((row) => `${row.data_name}@${row.version}`)
    .sort();
}

Deno.test("DataQueryService: a backfill larger than one chunk lets timers run between its catalog commits", async () => {
  const dir = Deno.makeTempDirSync({ prefix: "swamp-query-backfill-yield-" });
  const catalog = new CatalogStore(join(dir, ".swamp", "data", "_catalog.db"));
  using _cleanup = cleanupOnDispose(catalog, dir);
  writeTypeData(dir, "test-model", 60, 20);

  let commits = 0;
  const upsert = catalog.upsertNamesRecomputingFlags.bind(catalog);
  catalog.upsertNamesRecomputingFlags = (rows) => {
    upsert(rows);
    commits++;
  };
  // a timer firing with some commits made and more to come ran between them
  const seenBetween: number[] = [];
  const tick = () => {
    if (commits > 0) seenBetween.push(commits);
    timer = setTimeout(tick, 0);
  };
  let timer = setTimeout(tick, 0);
  try {
    const service = new DataQueryService(
      catalog,
      new FileSystemUnifiedDataRepository(dir, undefined, catalog),
    );
    await service.query('modelName == "ingest"');
  } finally {
    clearTimeout(timer);
  }

  assert(commits > 1, `expected chunked commits, got ${commits}`);
  assert(
    seenBetween.some((seen) => seen < commits),
    `no timer ran between the ${commits} commits`,
  );
  assertEquals(catalog.isPopulated(), true);
  assertEquals(catalog.count(), 1200);
  assertEquals(latestVersions(catalog, "test-model").length, 60);
});

Deno.test("DataQueryService: services sharing one catalog and data repository walk the disk once for a backfill", async () => {
  const dir = Deno.makeTempDirSync({ prefix: "swamp-query-backfill-once-" });
  const catalog = new CatalogStore(join(dir, ".swamp", "data", "_catalog.db"));
  using _cleanup = cleanupOnDispose(catalog, dir);
  writeTypeData(dir, "test-model", 3, 2);
  const dataRepo = new FileSystemUnifiedDataRepository(dir, undefined, catalog);
  let walks = 0;
  const findAllGlobal = dataRepo.findAllGlobal.bind(dataRepo);
  dataRepo.findAllGlobal = (options) => {
    walks++;
    return findAllGlobal(options);
  };

  const first = new DataQueryService(catalog, dataRepo);
  const second = new DataQueryService(catalog, dataRepo);
  await Promise.all([
    first.query('modelName == "ingest"'),
    second.query('modelName == "ingest"'),
    second.getLatestRecord("ingest", "d-0"),
  ]);
  assertEquals(walks, 1);

  catalog.invalidate();
  await second.query('modelName == "ingest"');
  assertEquals(walks, 2, "a later invalidation starts a fresh walk");
});

/** walks after setup block until release() or their signal aborts */
async function invalidatedAfterPull(prefix: string) {
  const dir = Deno.makeTempDirSync({ prefix });
  const catalog = new CatalogStore(join(dir, ".swamp", "data", "_catalog.db"));
  const cleanup = cleanupOnDispose(catalog, dir);
  const dataRepo = new FileSystemUnifiedDataRepository(dir, undefined, catalog);
  const service = new DataQueryService(catalog, dataRepo);
  try {
    writeTypeData(dir, "test-model", 2, 1);
    await service.query('modelName == "ingest"');
    writeTypeData(dir, "late-model", 3, 1, "late");
    catalog.invalidate();
  } catch (error) {
    cleanup[Symbol.dispose]();
    throw error;
  }

  const walk = dataRepo.findAllGlobal.bind(dataRepo);
  let gate = Promise.withResolvers<void>();
  let failWalks = 0;
  const state = { walks: 0, entered: Promise.withResolvers<void>() };
  dataRepo.findAllGlobal = async (options) => {
    state.walks++;
    state.entered.resolve();
    const signal = options?.signal;
    signal?.throwIfAborted();
    const aborted = Promise.withResolvers<never>();
    const onAbort = () => aborted.reject(signal?.reason);
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      await Promise.race([gate.promise, aborted.promise]);
    } finally {
      signal?.removeEventListener("abort", onAbort);
    }
    if (failWalks > 0) {
      failWalks--;
      throw new Error("walk failed");
    }
    return await walk(options);
  };
  return {
    catalog,
    dataRepo,
    service,
    state,
    release() {
      gate.resolve();
    },
    hold() {
      gate = Promise.withResolvers<void>();
      state.entered = Promise.withResolvers<void>();
    },
    failWalks(count: number) {
      failWalks = count;
    },
    cleanup,
  };
}

Deno.test("DataQueryService.query: allowStaleCatalog answers from the last complete catalog while the rebuild walks", async () => {
  const fx = await invalidatedAfterPull("swamp-query-stale-read-");
  using _cleanup = fx.cleanup;

  const before = await fx.service.query('modelName == "late"', {
    allowStaleCatalog: true,
  });
  assertEquals(before.length, 0, "the walk is held, so the pull is not in");
  assertEquals(
    (await fx.service.query('modelName == "ingest"', {
      allowStaleCatalog: true,
    })).length,
    2,
  );
  assertEquals(fx.state.walks, 1, "stale reads share one walk");
  assertEquals(fx.catalog.isPopulated(), false);

  fx.release();
  await waitFor(
    () => fx.catalog.isPopulated(),
    "the rebuild populates the catalog",
  );
  assertEquals(
    (await fx.service.query('modelName == "late"', {
      allowStaleCatalog: true,
    })).length,
    3,
  );
});

Deno.test("DataQueryService.query: without allowStaleCatalog an invalidated catalog waits for the walk", async () => {
  const fx = await invalidatedAfterPull("swamp-query-stale-blocking-");
  using _cleanup = fx.cleanup;

  let answered = false;
  const pending = fx.service.query('modelName == "late"').then((results) => {
    answered = true;
    return results;
  });
  // a stale read returns once a walk is in flight, which the held walk is
  await fx.service.query("true", { allowStaleCatalog: true });
  assertEquals(answered, false, "the read waits while the walk is held");
  assertEquals(fx.state.walks, 1);

  fx.release();
  assertEquals((await pending).length, 3);
});

Deno.test("DataQueryService.query: allowStaleCatalog still waits on a catalog never populated", async () => {
  const dir = Deno.makeTempDirSync({ prefix: "swamp-query-stale-first-" });
  const catalog = new CatalogStore(join(dir, ".swamp", "data", "_catalog.db"));
  using _cleanup = cleanupOnDispose(catalog, dir);
  writeTypeData(dir, "test-model", 2, 1);
  const service = new DataQueryService(
    catalog,
    new FileSystemUnifiedDataRepository(dir, undefined, catalog),
  );

  const results = await service.query('modelName == "ingest"', {
    allowStaleCatalog: true,
  });
  assertEquals(results.length, 2);
  assertEquals(catalog.isPopulated(), true);
});

Deno.test("DataQueryService.query: a stale read starts no walk beside an overtaken one, a waiting read does", async () => {
  const fx = await invalidatedAfterPull("swamp-query-stale-overtaken-");
  using _cleanup = fx.cleanup;

  await fx.service.query("true", { allowStaleCatalog: true });
  assertEquals(fx.state.walks, 1);
  fx.catalog.invalidate();
  await fx.service.query("true", { allowStaleCatalog: true });
  assertEquals(fx.state.walks, 1, "the walk in flight will refresh the rows");

  const waiting = fx.service.query('modelName == "late"');
  await waitFor(() => fx.state.walks === 2, "the waiting read starts its walk");
  fx.release();
  assertEquals((await waiting).length, 3);
  await fx.service.stopBackfills();
});

Deno.test("DataQueryService.query: after a failed background walk the next stale read waits, so a lasting failure reaches it", async () => {
  const fx = await invalidatedAfterPull("swamp-query-stale-failed-");
  using _cleanup = fx.cleanup;

  fx.failWalks(2);
  await fx.service.query("true", { allowStaleCatalog: true });
  fx.release();
  await fx.service.backfillsSettled();
  assertEquals(fx.catalog.isPopulated(), false);

  await assertRejects(
    () => fx.service.query("true", { allowStaleCatalog: true }),
    Error,
    "walk failed",
  );
  assertEquals(
    (await fx.service.query('modelName == "late"', {
      allowStaleCatalog: true,
    })).length,
    3,
    "the read waited for a walk that succeeded",
  );
  assertEquals(fx.state.walks, 3, "each failed walk left no entry to join");

  fx.catalog.invalidate();
  fx.hold();
  await fx.service.query("true", { allowStaleCatalog: true });
  assertEquals(
    fx.catalog.isPopulated(),
    false,
    "a success restores stale reads",
  );
  const stopped = fx.service.stopBackfills();
  fx.release();
  await stopped;
});

Deno.test("DataQueryService.stopBackfills: aborts a walk still on disk, and stale reads after it start none", async () => {
  const fx = await invalidatedAfterPull("swamp-query-stale-stop-");
  using _cleanup = fx.cleanup;

  await fx.service.query("true", { allowStaleCatalog: true });
  await fx.state.entered.promise;
  // never released: the walk's own signal must end it
  await fx.service.stopBackfills();
  assertEquals(fx.catalog.isPopulated(), false);
  assertEquals(
    (await fx.service.query('modelName == "late"', {
      allowStaleCatalog: true,
    })).length,
    0,
    "the aborted walk committed nothing",
  );
  assertEquals(fx.state.walks, 1, "a stale read after the stop starts no walk");
  await assertRejects(
    () => fx.service.query('modelName == "late"'),
    DOMException,
    undefined,
    "a read that waits after the stop fails instead of walking",
  );
  assertEquals(fx.catalog.isPopulated(), false);
  await fx.service.backfillsSettled();
});

Deno.test("DataQueryService.stopBackfills: waitMs bounds a walk that has not reached its next abort check", async () => {
  const fx = await invalidatedAfterPull("swamp-query-stale-stop-cap-");
  using _cleanup = fx.cleanup;
  fx.release();
  const busy = Promise.withResolvers<void>();
  const walk = fx.dataRepo.findAllGlobal;
  fx.dataRepo.findAllGlobal = async (options) => {
    await busy.promise;
    return await walk({ ...options, signal: undefined });
  };

  await fx.service.query("true", { allowStaleCatalog: true });
  await fx.service.stopBackfills({ waitMs: 0 });
  busy.resolve();
  await fx.service.backfillsSettled();
  assertEquals(fx.catalog.isPopulated(), false, "the walk wrote nothing");
});

Deno.test("DataQueryService.query: a stale read beside a rebuild leaves the event loop a turn before it reads", async () => {
  const fx = await invalidatedAfterPull("swamp-query-stale-paced-");
  using _cleanup = fx.cleanup;
  await fx.service.query("true", { allowStaleCatalog: true });

  const events: string[] = [];
  // nothing before the pacer yields a macrotask, so only the pacer lets it run
  setTimeout(() => events.push("timer"), 0);
  await fx.service.query("true", {
    allowStaleCatalog: true,
    include: () => {
      if (!events.includes("reads")) events.push("reads");
      return Promise.resolve(true);
    },
  });
  assertEquals(events, ["timer", "reads"]);

  const stopped = fx.service.stopBackfills();
  fx.release();
  await stopped;
});

Deno.test("DataQueryService.query: a stale walk another service on the catalog started and lost makes this service's next read wait", async () => {
  const fx = await invalidatedAfterPull("swamp-query-stale-failed-shared-");
  using _cleanup = fx.cleanup;
  const other = new DataQueryService(fx.catalog, fx.dataRepo);

  fx.failWalks(1);
  await other.query("true", { allowStaleCatalog: true });
  fx.release();
  await fx.service.backfillsSettled();
  assertEquals(
    (await fx.service.query('modelName == "late"', {
      allowStaleCatalog: true,
    })).length,
    3,
    "the read waited for a walk that succeeded",
  );
});

Deno.test("DataQueryService.stopBackfills: reaches every service's walk on the catalog and refuses new ones", async () => {
  const fx = await invalidatedAfterPull("swamp-query-stale-stop-all-");
  using _cleanup = fx.cleanup;
  const other = new DataQueryService(fx.catalog, fx.dataRepo);

  const waiting = other.query('modelName == "late"');
  await fx.state.entered.promise;
  await fx.service.stopBackfills();
  await assertRejects(() => waiting, DOMException);
  await assertRejects(() => other.query('modelName == "late"'), DOMException);
  assertEquals(fx.state.walks, 1, "the stopped catalog starts no walk");
  assertEquals(fx.catalog.isPopulated(), false);
});

Deno.test("DataQueryService.query: an invalidation whose rows moved is never read stale", async () => {
  const fx = await invalidatedAfterPull("swamp-query-stale-moved-");
  using _cleanup = fx.cleanup;

  fx.catalog.invalidate({ rowsMoved: true });
  assertEquals(fx.catalog.wasPopulated(), false);
  let answered = false;
  const pending = fx.service.query('modelName == "late"', {
    allowStaleCatalog: true,
  }).then((results) => {
    answered = true;
    return results;
  });
  await fx.state.entered.promise;
  assertEquals(answered, false, "the read waits for the walk");
  fx.release();
  assertEquals((await pending).length, 3);
});

Deno.test("DataQueryService.ensurePopulated: traces the population a read waits on", async () => {
  await withCapturedSpans(async (spans) => {
    const fx = await invalidatedAfterPull("swamp-query-populate-span-");
    using _cleanup = fx.cleanup;
    fx.release();
    const setup = spans.length;
    const since = () => spans.slice(setup);

    await fx.service.query("true");
    const populate = findSpan(since(), "swamp.data.catalog.populate");
    assertEquals(
      populate.attributes["swamp.data.catalog.populate.role"],
      "ran",
    );
    const backfill = findSpan(since(), "swamp.data.catalog.backfill");
    assert(isChildOf(backfill, populate));
    assertEquals(
      backfill.attributes["swamp.data.catalog.backfill.outcome"],
      "populated",
    );
    assertEquals(backfill.attributes["swamp.data.catalog.backfill.rows"], 5);

    fx.catalog.invalidate();
    fx.hold();
    await fx.service.query("true", { allowStaleCatalog: true });
    const roles = since().filter((span) =>
      span.name === "swamp.data.catalog.populate"
    ).map((span) => span.attributes["swamp.data.catalog.populate.role"]);
    assertEquals(roles, ["ran", "stale"]);

    const stopped = fx.service.stopBackfills();
    fx.release();
    await stopped;
    const outcomes = since().filter((span) =>
      span.name === "swamp.data.catalog.backfill"
    ).map((span) => span.attributes["swamp.data.catalog.backfill.outcome"]);
    assertEquals(outcomes, ["populated", "aborted"]);
  });
});

Deno.test("DataQueryService.refreshTypes: re-reads only the given types and keeps the catalog populated", async () => {
  const dir = Deno.makeTempDirSync({ prefix: "swamp-query-refresh-types-" });
  const catalog = new CatalogStore(join(dir, ".swamp", "data", "_catalog.db"));
  using _cleanup = cleanupOnDispose(catalog, dir);
  writeTypeData(dir, "access-model", 2, 1, "access");
  writeTypeData(dir, "other-model", 2, 1, "other");
  const dataRepo = new FileSystemUnifiedDataRepository(dir, undefined, catalog);
  const service = new DataQueryService(catalog, dataRepo);
  await service.query("true");
  assertEquals(latestVersions(catalog, "access-model"), ["d-0@1", "d-1@1"]);

  writeTypeData(dir, "access-model", 3, 2, "access");
  writeTypeData(dir, "other-model", 2, 2, "other");
  // a peer's GC removed d-0@1, so only the stored row still flags it latest
  Deno.removeSync(
    join(dir, ".swamp", "data", "access-model", "model-001", "d-0", "1"),
    { recursive: true },
  );
  // a reader at every read the refresh awaits and after its commit never sees
  // two latest rows
  let mostLatest = 0;
  let committed = false;
  let samplesBeforeCommit = 0;
  let samplesAfterCommit = 0;
  const sample = () => {
    if (committed) samplesAfterCommit++;
    else samplesBeforeCommit++;
    for (const name of ["d-0", "d-1"]) {
      const latest = [...catalog.iterate()].filter((row) =>
        row.type_normalized === "access-model" && row.data_name === name &&
        row.is_latest === 1
      ).length;
      mostLatest = Math.max(mostLatest, latest);
    }
  };
  const findAllForType = dataRepo.findAllForType.bind(dataRepo);
  dataRepo.findAllForType = (type, options) => {
    sample();
    return findAllForType(type, options);
  };
  const listVersions = dataRepo.listVersions.bind(dataRepo);
  dataRepo.listVersions = (type, modelId, dataName) => {
    sample();
    return listVersions(type, modelId, dataName);
  };
  const findByName = dataRepo.findByName.bind(dataRepo);
  dataRepo.findByName = (type, modelId, dataName, version) => {
    sample();
    return findByName(type, modelId, dataName, version);
  };
  const commit = catalog.removeVanishedAndUpsert.bind(catalog);
  catalog.removeVanishedAndUpsert = (candidates, stillGone, rows) => {
    commit(candidates, stillGone, rows);
    committed = true;
    sample();
  };

  await service.refreshTypes([ModelType.create("access-model")]);

  assert(samplesBeforeCommit > 0, "no reader ran before the commit");
  assertEquals(samplesAfterCommit, 1);
  assertEquals(mostLatest, 1);

  assertEquals(catalog.isPopulated(), true);
  assertEquals(latestVersions(catalog, "access-model"), [
    "d-0@2",
    "d-1@2",
    "d-2@2",
  ]);
  assertEquals(latestVersions(catalog, "other-model"), ["d-0@1", "d-1@1"]);
});

Deno.test("DataQueryService.refreshTypes: leaves an unpopulated catalog to its full backfill", async () => {
  const dir = Deno.makeTempDirSync({ prefix: "swamp-query-refresh-empty-" });
  const catalog = new CatalogStore(join(dir, ".swamp", "data", "_catalog.db"));
  using _cleanup = cleanupOnDispose(catalog, dir);
  writeTypeData(dir, "access-model", 2, 1, "access");
  const service = new DataQueryService(
    catalog,
    new FileSystemUnifiedDataRepository(dir, undefined, catalog),
  );

  await service.refreshTypes([ModelType.create("access-model")]);

  assertEquals(catalog.count(), 0);
  assertEquals(catalog.isPopulated(), false);
});

Deno.test("DataQueryService: a reader that does not wait for a backfill never sees two latest rows for one name", async () => {
  const dir = Deno.makeTempDirSync({ prefix: "swamp-query-backfill-flags-" });
  const catalog = new CatalogStore(join(dir, ".swamp", "data", "_catalog.db"));
  using _cleanup = cleanupOnDispose(catalog, dir);
  writeTypeData(dir, "test-model", 1, 2);
  // a newer version the walk cannot see: written through after the walk read
  // the name, so its metadata is on disk but its marker has not moved yet
  catalog.upsert(makeRow({ data_name: "d-0", version: 5, id: "newer" }));
  const newer = join(
    dir,
    ".swamp",
    "data",
    "test-model",
    "model-001",
    "d-0",
    "5",
  );
  ensureDirSync(newer);
  Deno.writeTextFileSync(join(newer, "metadata.yaml"), "");
  catalog.invalidate();

  let mostLatest = 0;
  const tick = () => {
    const latest =
      [...catalog.iterate()].filter((row) =>
        row.data_name === "d-0" && row.is_latest === 1
      ).length;
    mostLatest = Math.max(mostLatest, latest);
    timer = setTimeout(tick, 0);
  };
  let timer = setTimeout(tick, 0);
  try {
    await new DataQueryService(
      catalog,
      new FileSystemUnifiedDataRepository(dir, undefined, catalog),
    ).query("true");
  } finally {
    clearTimeout(timer);
  }

  assertEquals(mostLatest, 1);
  assertEquals(latestVersions(catalog, "test-model"), ["d-0@5"]);
});

Deno.test("DataQueryService: a query never joins a backfill an invalidation overtook", async () => {
  const dir = Deno.makeTempDirSync({ prefix: "swamp-query-backfill-stale-" });
  const catalog = new CatalogStore(join(dir, ".swamp", "data", "_catalog.db"));
  using _cleanup = cleanupOnDispose(catalog, dir);
  writeTypeData(dir, "test-model", 2, 1);
  const dataRepo = new FileSystemUnifiedDataRepository(dir, undefined, catalog);
  let walks = 0;
  let invalidated = false;
  let release = () => {};
  const held = new Promise<void>((resolve) => release = resolve);
  const findAllGlobal = dataRepo.findAllGlobal.bind(dataRepo);
  dataRepo.findAllGlobal = async (options) => {
    walks++;
    const found = await findAllGlobal(options);
    // the first walk is overtaken by an invalidation and held until released
    if (walks === 1) {
      catalog.invalidate();
      invalidated = true;
      await held;
    }
    return found;
  };

  const first = new DataQueryService(catalog, dataRepo).ensurePopulated();
  await waitFor(() => invalidated, "the first walk was overtaken");
  const second = new DataQueryService(catalog, dataRepo).ensurePopulated();
  try {
    await waitFor(() => walks === 2, "the second query starts its own walk");
    await second;
    assertEquals(catalog.isPopulated(), true);
  } finally {
    release();
    await first;
  }
});

Deno.test("DataQueryService.findRecordedOwners: returns the owners the catalog records in the repository's own namespace", async () => {
  using t = setupTest();
  const { catalog, service } = t;
  catalog.upsert(makeRow({ model_name: "orphan", model_id: "id-local" }));
  catalog.upsert(
    makeRow({ model_name: "orphan", model_id: "id-peer", namespace: "peer" }),
  );

  assertEquals(await service.findRecordedOwners("orphan", "my-data"), [
    { modelType: "test-model", modelId: "id-local", modelName: "orphan" },
  ]);
  assertEquals(await service.findRecordedOwners("orphan", "absent"), []);
});

Deno.test("DataQueryService.findRecordedOwnersWithData: drops an owner whose files are gone only where stale rows are filtered and nothing is owed", async () => {
  const dir = Deno.makeTempDirSync({ prefix: "swamp-query-owners-" });
  const catalog = new CatalogStore(join(dir, ".swamp", "data", "_catalog.db"));
  using _cleanup = cleanupOnDispose(catalog, dir);
  catalog.markPopulated();
  const dataRepo = new FileSystemUnifiedDataRepository(dir, undefined, catalog);
  catalog.upsert(makeRow({ model_name: "target", model_id: "id-deleted" }));
  catalog.upsert(
    makeRow({
      model_name: "target",
      model_id: "id-live",
      id: "00000000-0000-1000-8000-000000000002",
    }),
  );
  const livePath = join(
    dir,
    ".swamp",
    "data",
    "test-model",
    "id-live",
    "my-data",
    "1",
  );
  ensureDirSync(livePath);
  Deno.writeTextFileSync(join(livePath, "raw"), "{}");
  const ids = async (service: DataQueryService) =>
    (await service.findRecordedOwnersWithData("target")).map((o) => o.modelId);

  assertEquals(
    await ids(
      new DataQueryService(catalog, dataRepo, { filterStaleRows: true }),
    ),
    ["id-live"],
  );
  assertEquals(await ids(new DataQueryService(catalog, dataRepo)), [
    "id-deleted",
    "id-live",
  ]);
  dataRepo.contentMayBeOwed = () => true;
  assertEquals(
    await ids(
      new DataQueryService(catalog, dataRepo, { filterStaleRows: true }),
    ),
    ["id-deleted", "id-live"],
  );
});

// past V8's maximum string length; zero pages stay unmapped until touched,
// and TextDecoder refuses the length before reading a byte
function oversizedContent(): Uint8Array {
  return new Uint8Array((1 << 29) + 16);
}

Deno.test("DataQueryService: a foreign record too large to decode fails the query by name instead of reading as empty", async () => {
  using t = setupForeignTest(() => Promise.resolve(oversizedContent()));
  const { catalog, service } = t;
  catalog.upsert(foreignRow({ version: 4 }));

  const error = await assertRejects(
    () => service.query('modelName == "scanner"', { loadAttributes: true }),
    UserError,
    "Data scanner/results version 4",
  );
  assertEquals(error.code, "data_content_too_large");

  catalog.close();
});

Deno.test("DataQueryService: a projected foreign record too large to decode fails by name instead of projecting empty content", async () => {
  using t = setupForeignTest(
    soloReadingFetcher(() => Promise.resolve(oversizedContent())),
    "alpha",
  );
  const { catalog, service } = t;
  catalog.upsert(foreignRow({ namespace: "", version: 5 }));

  const error = await assertRejects(
    () => service.query('ns == ""', { select: "content" }),
    UserError,
    "Data scanner/results version 5",
  );
  assertEquals(error.code, "data_content_too_large");

  catalog.close();
});

// a heap of 1000 bytes refuses any item past a third of it
function smallHeapGuard(): ResourceLoadGuard {
  return new ResourceLoadGuard({
    heapLimitBytes: () => 1000,
    heapUsedBytes: () => 0,
  }, 50);
}

Deno.test("DataQueryService: an oversized foreign JSON row is refused by name before it is fetched", async () => {
  let fetched = 0;
  using t = setupForeignTest(
    () => {
      fetched++;
      return Promise.resolve(jsonBytes({ big: "x".repeat(400) }));
    },
    undefined,
    smallHeapGuard(),
  );
  const { catalog, service } = t;
  catalog.upsert(foreignRow({ size: 400 }));

  await assertRejects(
    () => service.getLatestRecord("scanner", "results", "security"),
    ResourceTooLargeToLoadError,
    "scanner/results@v1",
  );
  await assertRejects(
    () => service.query('modelName == "scanner"', { loadAttributes: true }),
    ResourceTooLargeToLoadError,
    "scanner/results@v1",
  );
  assertEquals(fetched, 0);

  catalog.close();
});

Deno.test("DataQueryService: a foreign JSON body dense past the heap is refused on its parsed structure, whatever its recorded size", async () => {
  const dense = new TextEncoder().encode(JSON.stringify(Array(100).fill("")));
  using t = setupForeignTest(
    () => Promise.resolve(dense),
    undefined,
    smallHeapGuard(),
  );
  const { catalog, service } = t;
  catalog.upsert(foreignRow({ size: 60 }));

  assert(dense.length * 3 <= 1000, "the byte factor alone must admit it");
  await assertRejects(
    () => service.getLatestRecord("scanner", "results", "security"),
    ResourceTooLargeToLoadError,
    "scanner/results@v1",
  );

  catalog.close();
});

Deno.test("DataQueryService: select content refuses an oversized solo-namespace body read from a namespaced checkout, before the fetch or on its bytes", async () => {
  let fetched = 0;
  using t = setupForeignTest(
    soloReadingFetcher(() => {
      fetched++;
      return Promise.resolve(new TextEncoder().encode("x".repeat(400)));
    }),
    "alpha",
    smallHeapGuard(),
  );
  const { catalog, service } = t;
  catalog.upsert(foreignRow({ namespace: "", size: 400 }));

  await assertRejects(
    () => service.query('ns == ""', { select: "content" }),
    ResourceTooLargeToLoadError,
    "scanner/results@v1",
  );
  assertEquals(fetched, 0);

  catalog.upsert(foreignRow({
    namespace: "",
    data_name: "notes",
    content_type: "text/plain",
    size: 10,
  }));
  await assertRejects(
    () => service.query('ns == "" && name == "notes"', { select: "content" }),
    ResourceTooLargeToLoadError,
    "scanner/notes@v1",
  );
  assertEquals(fetched, 1);

  catalog.close();
});

Deno.test("DataQueryService: select content refuses a foreign text body past the text-length limit before it is fetched", async () => {
  let fetched = 0;
  using t = setupForeignTest(
    soloReadingFetcher(() => {
      fetched++;
      return Promise.resolve(new TextEncoder().encode("x".repeat(500)));
    }),
    "alpha",
    new ResourceLoadGuard(
      {
        heapLimitBytes: () => 1_000_000,
        heapUsedBytes: () => 0,
      },
      50,
      400,
    ),
  );
  const { catalog, service } = t;
  catalog.upsert(foreignRow({
    namespace: "",
    content_type: "text/plain",
    size: 500,
  }));

  const error = await assertRejects(
    () => service.query('ns == ""', { select: "content" }),
    ResourceTooLargeToLoadError,
    "scanner/results@v1",
  );
  assertEquals(error.reason, "text-length");
  assertEquals(fetched, 0);

  catalog.close();
});

Deno.test("DataQueryService: select content counts the fetched bytes of foreign JSON toward the page, not the recorded size", async () => {
  const body = jsonBytes({ a: "x".repeat(20) });
  using t = setupForeignTest(
    soloReadingFetcher(() => Promise.resolve(body)),
    "alpha",
    new ResourceLoadGuard({
      heapLimitBytes: () => 1000,
      heapUsedBytes: () => 920,
    }, 50),
  );
  const { catalog, service } = t;
  catalog.upsert(foreignRow({ namespace: "", data_name: "one", size: 0 }));
  catalog.upsert(foreignRow({ namespace: "", data_name: "two", size: 0 }));

  assert(body.length < 50 && body.length * 2 >= 50);
  assertEquals(
    await service.query('ns == "" && name == "one"', { select: "content" }),
    [{ a: "x".repeat(20) }],
  );
  await assertRejects(
    () => service.query('ns == ""', { select: "content" }),
    ResourceTooLargeToLoadError,
  );

  catalog.close();
});

const sbom = (...components: Array<{ name: string; version: string }>) =>
  text(JSON.stringify({ bomFormat: "CycloneDX", components }));

function setupSboms(): ReturnType<typeof setupWithContent> {
  return setupWithContent([
    {
      name: "image-a",
      contentType: "application/json",
      bytes: sbom(
        { name: "openssl", version: "3.0.13" },
        { name: "zlib", version: "1.3" },
      ),
    },
    {
      name: "image-b",
      contentType: "application/json",
      bytes: sbom({ name: "zlib", version: "1.2.13" }),
    },
  ]);
}

const namesOf = (results: unknown) =>
  (results as DataRecord[]).map((r) => r.name).sort();

Deno.test("DataQueryService: list macros over attributes find the records whose list holds a match", () => {
  using t = setupSboms();
  const { service } = t;
  assertEquals(
    namesOf(service.querySync(
      'modelName == "ingest" && attributes.components.exists(c, c.name == "openssl")',
    )),
    ["image-a"],
  );
  assertEquals(
    namesOf(service.querySync(
      'attributes.components.exists(c, c.name == "openssl" && c.version.startsWith("3."))',
    )),
    ["image-a"],
  );
  assertEquals(
    namesOf(service.querySync(
      'attributes.components.exists(c, c.name == "curl")',
    )),
    [],
  );
  assertEquals(
    namesOf(service.querySync(
      'attributes.components.all(c, c.name == "zlib")',
    )),
    ["image-b"],
  );
  assertEquals(
    namesOf(service.querySync(
      'attributes.components.exists_one(c, c.name == "zlib")',
    )),
    ["image-a", "image-b"],
  );
  assertEquals(
    namesOf(service.querySync(
      'size(attributes.components.filter(c, c.name == "zlib" && c.version == "1.3")) > 0',
    )),
    ["image-a"],
  );
  assertEquals(
    namesOf(service.querySync(
      'attributes.components.map(c, c.name).exists(n, n == "openssl")',
    )),
    ["image-a"],
  );
  assertEquals(
    namesOf(service.querySync(
      'attributes.components.exists(c, c.name == "zlib") && attributes.components.exists(c, c.version == "1.2.13")',
    )),
    ["image-b"],
  );
});

Deno.test("DataQueryService: a list macro projects in select", () => {
  using t = setupSboms();
  const results = t.service.querySync('name == "image-a"', {
    select: "attributes.components.map(c, c.name)",
  });
  assertEquals(results, [["openssl", "zlib"]]);
});

Deno.test("DataQueryService: a macro over the tags map binds its keys", () => {
  using t = setupSboms();
  assertEquals(
    namesOf(t.service.querySync('tags.exists(k, k == "specName")')),
    ["image-a", "image-b"],
  );
  assertEquals(
    namesOf(t.service.querySync('tags.exists(k, k == "missing")')),
    [],
  );
});

Deno.test("DataQueryService: a binder named like a field shadows it inside the macro and the field still loads when read outside", () => {
  using t = setupSboms();
  const { service } = t;
  assertEquals(
    namesOf(service.querySync(
      'attributes.components.exists(content, content.name == "openssl")',
    )),
    ["image-a"],
  );
  assertEquals(
    namesOf(service.querySync(
      'attributes.components.exists(content, content.name == "zlib") && content.components.size() == 1',
    )),
    ["image-b"],
  );
  assertEquals(
    namesOf(service.querySync(
      'tags.exists(k, k == "specName" && content.components.exists(c, c.name == "openssl"))',
    )),
    ["image-a"],
  );
});

Deno.test("DataQueryService: an unknown field inside a macro body, or a binder used outside its macro, is still refused", () => {
  using t = setupSboms();
  const { service } = t;
  assertThrows(
    () =>
      service.querySync(
        "attributes.components.exists(c, bogus == c.name)",
      ),
    UserError,
    'Unknown field "bogus"',
  );
  assertThrows(
    () =>
      service.querySync(
        'attributes.components.exists(c, c.name == "zlib") && c.name == "zlib"',
      ),
    UserError,
    'Unknown field "c"',
  );
});

Deno.test("DataQueryService: cel.bind binds a value for its body in a predicate and in select", () => {
  using t = setupSboms();
  const { service } = t;
  assertEquals(
    namesOf(service.querySync(
      "cel.bind(cs, attributes.components, size(cs) == 2)",
    )),
    ["image-a"],
  );
  assertEquals(
    namesOf(service.querySync(
      'cel.bind(cs, attributes.components, cs.exists(c, c.name == "openssl"))',
    )),
    ["image-a"],
  );
  assertEquals(
    namesOf(service.querySync(
      'cel.bind(cs, attributes.components, cel.bind(n, size(cs), n == 1 && cs[0].name == "zlib"))',
    )),
    ["image-b"],
  );
  const projected = service.querySync('name == "image-b"', {
    select: 'cel.bind(c, attributes.components[0], c.name + "@" + c.version)',
  });
  assertEquals(projected, ["zlib@1.2.13"]);
});

Deno.test("DataQueryService: an unknown field in a cel.bind init or body, or a bare cel, is still refused", () => {
  using t = setupSboms();
  const { service } = t;
  assertThrows(
    () => service.querySync("cel.bind(v, bogus, v > 1)"),
    UserError,
    'Unknown field "bogus"',
  );
  assertThrows(
    () => service.querySync("cel.bind(v, 1, v == bogus)"),
    UserError,
    'Unknown field "bogus"',
  );
  assertThrows(
    () => service.querySync("cel.x == 1"),
    UserError,
    'Unknown field "cel"',
  );
});

Deno.test("DataQueryService: a row whose file the datastore owes is hydrated and never dropped as stale; one it does not owe stays dropped", async () => {
  const dir = Deno.makeTempDirSync({ prefix: "swamp-query-owed-" });
  const catalog = new CatalogStore(join(dir, ".swamp", "data", "_catalog.db"));
  using _cleanup = cleanupOnDispose(catalog, dir);
  catalog.markPopulated();
  const owed = new Set<string>();
  const hydrated: string[] = [];
  const owedHook = Object.assign(
    (absPath: string): Promise<boolean> => {
      if (!owed.delete(absPath)) return Promise.resolve(false);
      ensureDirSync(dirname(absPath));
      Deno.writeTextFileSync(absPath, JSON.stringify({ result: "owed" }));
      hydrated.push(absPath);
      return Promise.resolve(true);
    },
    { owedOnly: true as const },
  );
  const dataRepo = new FileSystemUnifiedDataRepository(
    dir,
    undefined,
    catalog,
    undefined,
    owedHook,
  );
  const service = new DataQueryService(catalog, dataRepo, {
    filterStaleRows: true,
  });
  const owedRow = makeRow({
    model_name: "owed-model",
    type_normalized: "test/owed-type",
    model_id: "owed-model-id",
    size: JSON.stringify({ result: "owed" }).length,
  });
  const goneRow = makeRow({
    model_name: "gone-model",
    type_normalized: "test/gone-type",
    model_id: "gone-model-id",
    id: "00000000-0000-1000-8000-000000000002",
  });
  catalog.upsert(owedRow);
  catalog.upsert(goneRow);
  const owedPath = dataRepo.getContentPath(
    ModelType.create(owedRow.type_normalized),
    owedRow.model_id,
    owedRow.data_name,
    owedRow.version,
  );
  owed.add(owedPath);

  const results = await service.query(
    'modelName == "owed-model" && attributes.result == "owed"',
  ) as DataRecord[];
  assertEquals(results.map((r) => r.modelId), ["owed-model-id"]);
  assertEquals(results[0].attributes, { result: "owed" });
  assertEquals(hydrated, [owedPath]);
  assertEquals(await service.query('modelName == "gone-model"'), []);
});

Deno.test("DataQueryService: a synchronous query keeps a row whose file the datastore may owe, since it cannot hydrate it", () => {
  const dir = Deno.makeTempDirSync({ prefix: "swamp-query-owed-sync-" });
  const catalog = new CatalogStore(join(dir, ".swamp", "data", "_catalog.db"));
  using _cleanup = cleanupOnDispose(catalog, dir);
  catalog.markPopulated();
  const owedHook = Object.assign(
    (_absPath: string): Promise<boolean> => Promise.resolve(false),
    { owedOnly: true as const },
  );
  const owing = new FileSystemUnifiedDataRepository(
    dir,
    undefined,
    catalog,
    undefined,
    owedHook,
  );
  catalog.upsert(makeRow({
    model_name: "owed-model",
    type_normalized: "test/owed-type",
    model_id: "owed-model-id",
    version: 3,
  }));

  const kept = new DataQueryService(catalog, owing, { filterStaleRows: true })
    .querySync('modelName == "owed-model"') as DataRecord[];
  assertEquals(kept.map((r) => r.version), [3]);
  const dropped = new DataQueryService(
    catalog,
    new FileSystemUnifiedDataRepository(dir, undefined, catalog),
    { filterStaleRows: true },
  ).querySync('modelName == "owed-model"');
  assertEquals(dropped, []);
});

/**
 * a populated catalog over a real repository, and a second repository over the
 * same files with a catalog of its own: what it writes reaches the disk as a
 * datastore pull does, unseen by the first catalog
 */
function setupPulledModelTest() {
  const dir = Deno.makeTempDirSync({ prefix: "swamp-query-refresh-" });
  const catalog = new CatalogStore(join(dir, ".swamp", "data", "_catalog.db"));
  const dataRepo = new FileSystemUnifiedDataRepository(dir, undefined, catalog);
  const service = new DataQueryService(catalog, dataRepo);
  const pullerCatalog = new CatalogStore(join(dir, "puller.db"));
  const puller = new FileSystemUnifiedDataRepository(
    dir,
    undefined,
    pullerCatalog,
  );
  const type = ModelType.create("test/model");
  const save = async (
    repo: FileSystemUnifiedDataRepository,
    modelId: string,
    name: string,
  ) => {
    await repo.save(
      type,
      modelId,
      Data.create({
        name,
        contentType: "text/plain",
        lifetime: "infinite",
        garbageCollection: 10,
        tags: { type: "resource", modelName: "ingest" },
        ownerDefinition: { ownerType: "model-method", ownerRef: "test" },
      }),
      new TextEncoder().encode(name),
    );
  };
  const work = { globalWalks: 0 };
  const walk = dataRepo.findAllGlobal.bind(dataRepo);
  dataRepo.findAllGlobal = (...args) => {
    work.globalWalks++;
    return walk(...args);
  };
  const cleanup = cleanupOnDispose(catalog, dir);
  return {
    catalog,
    service,
    dataRepo,
    puller,
    type,
    save,
    work,
    [Symbol.dispose]() {
      pullerCatalog.close();
      cleanup[Symbol.dispose]();
    },
  };
}

const queriedVersions = async (service: DataQueryService, predicate: string) =>
  ((await service.query(predicate)) as DataRecord[])
    .map((r) => `${r.name}@${r.version}`)
    .sort();

Deno.test("DataQueryService.refreshModels: a pulled version, a removed name and a rename reach the catalog without a global walk", async () => {
  using t = setupPulledModelTest();
  const modelId = crypto.randomUUID();
  const otherId = crypto.randomUUID();
  await t.save(t.dataRepo, modelId, "a");
  await t.save(t.dataRepo, modelId, "gone");
  await t.save(t.dataRepo, modelId, "old");
  await t.save(t.dataRepo, otherId, "elsewhere");
  await t.service.query("true");
  const walks = t.work.globalWalks;

  await t.save(t.puller, modelId, "a");
  await t.puller.rename(t.type, modelId, "old", "new");
  await Deno.remove(
    dirname(t.dataRepo.getPath(t.type, modelId, "gone", 1)),
    { recursive: true },
  );
  await t.save(t.puller, otherId, "elsewhere");

  assertEquals(
    await t.service.refreshModels([
      { modelType: t.type.normalized, modelId },
    ]),
    true,
  );

  assertEquals(
    await queriedVersions(t.service, `modelId == "${modelId}"`),
    ["a@2", "new@1"],
  );
  assertEquals(
    names(
      await t.service.query(
        `modelName == "ingest" && name == "old" && modelId == "${modelId}"`,
      ),
    ),
    ["new"],
  );
  // the puller also wrote version 2 here, but only named behaviors are re-read
  assertEquals(
    await queriedVersions(t.service, `modelId == "${otherId}"`),
    ["elsewhere@1"],
  );
  assertEquals(t.work.globalWalks, walks);
});

Deno.test("DataQueryService.refreshModels: answers false and writes nothing on a catalog that is not populated", async () => {
  using t = setupPulledModelTest();
  const modelId = crypto.randomUUID();
  await t.save(t.puller, modelId, "a");

  assertEquals(
    await t.service.refreshModels([
      { modelType: t.type.normalized, modelId },
    ]),
    false,
  );
  assertEquals(t.catalog.count(), 0);
  assertEquals(t.work.globalWalks, 0);
});

// rows a peer's catalog kept for versions a pull deleted
function seedStaleRows(catalog: CatalogStore, versions: number[]): void {
  for (const version of versions) {
    catalog.upsert(makeRow({
      version,
      id: `00000000-0000-1000-8000-00000000010${version}`,
      is_latest: version === Math.max(...versions) ? 1 : 0,
    }));
  }
}

const REBUILDS = [
  {
    name: "async",
    run: (service: DataQueryService) => service.ensurePopulated(),
  },
  {
    name: "sync",
    run: (service: DataQueryService) => {
      service.querySync('name == "my-data"');
      return Promise.resolve();
    },
  },
] as const;

function vanishedRowsFixture(prefix: string) {
  const dir = Deno.makeTempDirSync({ prefix });
  const catalog = new CatalogStore(join(dir, ".swamp", "data", "_catalog.db"));
  const service = (localCacheComplete: boolean) =>
    new DataQueryService(
      catalog,
      new FileSystemUnifiedDataRepository(dir, undefined, catalog),
      { localCacheComplete },
    );
  return { dir, catalog, service };
}

for (const rebuild of REBUILDS) {
  Deno.test(`DataQueryService ${rebuild.name} backfill: a walked name's rows above its marker that a pull deleted are removed on a lazy cache, and its on-disk version is latest`, async () => {
    const { dir, catalog, service } = vanishedRowsFixture(
      "swamp-vanished-above-",
    );
    using _cleanup = cleanupOnDispose(catalog, dir);
    seedStaleRows(catalog, [1, 2, 3]);
    // the item was deleted and written again: only a new v1 is on disk
    writeBackfillVersions(dir, [1], { marker: 1 });

    await rebuild.run(service(false));

    assertEquals(backfilledRows(catalog), ["1:1"]);
    assertEquals(catalog.isPopulated(), true);
  });

  Deno.test(`DataQueryService ${rebuild.name} backfill: with a complete cache, a name with nothing on disk loses its rows; a lazy cache keeps them`, async () => {
    for (const complete of [true, false]) {
      const { dir, catalog, service } = vanishedRowsFixture(
        "swamp-vanished-gone-",
      );
      using _cleanup = cleanupOnDispose(catalog, dir);
      seedStaleRows(catalog, [1, 2]);
      catalog.upsert(makeRow({
        namespace: "infra",
        data_name: "other-data",
        id: "00000000-0000-1000-8000-000000000201",
      }));

      await rebuild.run(service(complete));

      assertEquals(backfilledRows(catalog), complete ? [] : ["1:0", "2:1"]);
      // another namespace's rows are never this repository's to remove
      assertEquals(
        [...catalog.iterate()].filter((r) => r.namespace === "infra").length,
        1,
      );
      assertEquals(catalog.isPopulated(), true);
    }
  });

  Deno.test(`DataQueryService ${rebuild.name} backfill: a walked name's row at or below its marker with no metadata is removed only from a complete cache`, async () => {
    for (const complete of [true, false]) {
      const { dir, catalog, service } = vanishedRowsFixture(
        "swamp-vanished-below-",
      );
      using _cleanup = cleanupOnDispose(catalog, dir);
      seedStaleRows(catalog, [1]);
      writeBackfillVersions(dir, [2, 3], { marker: 3 });

      await rebuild.run(service(complete));

      assertEquals(
        backfilledRows(catalog),
        complete ? ["2:0", "3:1"] : ["1:0", "2:0", "3:1"],
      );
    }
  });

  Deno.test(`DataQueryService ${rebuild.name} backfill: a row whose metadata is on disk is kept though the walk skips it`, async () => {
    const { dir, catalog, service } = vanishedRowsFixture(
      "swamp-vanished-kept-",
    );
    using _cleanup = cleanupOnDispose(catalog, dir);
    // v4 is above the marker (a write in flight), with its metadata written
    writeBackfillVersions(dir, [1, 2, 3, 4], { marker: 3, withoutRaw: [4] });
    catalog.upsert(makeRow({
      version: 4,
      id: "00000000-0000-1000-8000-000000000104",
      is_latest: 0,
    }));

    await rebuild.run(service(true));

    assertEquals(
      [...catalog.iterate()].filter((r) => r.data_name === "my-data")
        .map((r) => r.version).sort(),
      [1, 2, 3, 4],
    );
  });
}

Deno.test("DataQueryService: a backfill on a complete cache keeps an in-flight deferred write's pending row, so a later delete never promotes it", async () => {
  const dir = Deno.makeTempDirSync({ prefix: "swamp-vanished-pending-" });
  const catalog = new CatalogStore(join(dir, ".swamp", "data", "_catalog.db"));
  using _cleanup = cleanupOnDispose(catalog, dir);
  const dataRepo = new FileSystemUnifiedDataRepository(dir, undefined, catalog);
  const service = new DataQueryService(catalog, dataRepo, {
    localCacheComplete: true,
  });
  const type = ModelType.create("test/model");
  const data = Data.create({
    name: "out",
    contentType: "text/plain",
    lifetime: "infinite",
    garbageCollection: 100,
    tags: { type: "resource", modelName: "writer" },
    ownerDefinition: { ownerType: "model-method", ownerRef: "test/model:run" },
  });
  const bytes = new TextEncoder().encode("x");
  await dataRepo.save(type, "m1", data, bytes);
  await dataRepo.save(type, "m1", data, bytes);
  const inFlight = await dataRepo.allocateVersion(type, "m1", data, {
    deferred: true,
  });

  catalog.invalidate();
  await service.ensurePopulated();

  const pending = () =>
    [...catalog.iterate()].filter((r) => r.is_pending === 1).map((r) =>
      r.version
    );
  assertEquals(pending(), [inFlight.version]);
  await dataRepo.delete(type, "m1", "out", 2);
  const marker = Deno.readTextFileSync(
    join(dirname(dataRepo.getPath(type, "m1", "out", 1)), "latest"),
  ).trim();
  assertEquals(marker, "1");
  assertEquals(pending(), [inFlight.version]);
});

Deno.test({
  name:
    "DataQueryService: a row whose metadata cannot be read for a reason other than its absence is kept",
  ignore: Deno.build.os === "windows",
  fn: async () => {
    const { dir, catalog, service } = vanishedRowsFixture(
      "swamp-vanished-unreadable-",
    );
    using _cleanup = cleanupOnDispose(catalog, dir);
    seedStaleRows(catalog, [1, 2]);
    writeBackfillVersions(dir, [1], { marker: 1 });
    const nameDir = join(
      dir,
      ".swamp",
      "data",
      "test-model",
      "model-001",
      "my-data",
    );
    // the stale v2 row's directory exists but cannot be searched
    ensureDirSync(join(nameDir, "2"));
    Deno.chmodSync(join(nameDir, "2"), 0o000);
    try {
      await service(true).ensurePopulated();
      assertEquals(
        [...catalog.iterate()].some((r) =>
          r.data_name === "my-data" && r.version === 2
        ),
        true,
      );
    } finally {
      Deno.chmodSync(join(nameDir, "2"), 0o755);
    }
  },
});

Deno.test("DataQueryService.refreshTypes: removes a refreshed type's rows a pull deleted, in the transaction that upserts it, and leaves other types alone", async () => {
  const { dir, catalog, service } = vanishedRowsFixture(
    "swamp-vanished-refresh-",
  );
  using _cleanup = cleanupOnDispose(catalog, dir);
  writeBackfillVersions(dir, [1], { marker: 1 });
  const query = service(true);
  await query.ensurePopulated();
  seedStaleRows(catalog, [2, 3]);
  catalog.upsert(makeRow({
    type_normalized: "other-model",
    data_name: "other-data",
    id: "00000000-0000-1000-8000-000000000301",
  }));

  await query.refreshTypes([ModelType.create("test-model")]);

  assertEquals(backfilledRows(catalog), ["1:1"]);
  assertEquals(
    [...catalog.iterate()].filter((r) => r.type_normalized === "other-model")
      .length,
    1,
  );
  assertEquals(catalog.isPopulated(), true);
});

/** the WHERE clauses each catalog read is given; a whole-catalog read throws */
function spyCatalogReads(catalog: CatalogStore): string[] {
  const clauses: string[] = [];
  spyRowSources(catalog, (source) => {
    const iterateFiltered = source.iterateFiltered.bind(source);
    source.iterate = () => {
      throw new Error("read the whole catalog");
    };
    source.iterateFiltered = (whereClause, params) => {
      clauses.push(whereClause);
      return iterateFiltered(whereClause, params);
    };
  });
  return clauses;
}

function seedRunRows(catalog: CatalogStore): void {
  let n = 0;
  for (const run of ["run-a", "run-b"]) {
    for (const job of ["build", "test"]) {
      for (const step of ["compile", "lint"]) {
        for (let version = 1; version <= 3; version++) {
          n++;
          catalog.upsert(makeRow({
            id: `00000000-0000-1000-8000-${String(n).padStart(12, "0")}`,
            data_name: "log",
            version: n,
            is_latest: 0,
            workflow_run_id: run,
            job_name: job,
            step_name: step,
            model_id: `model-${job}-${step}`,
          }));
          catalog.upsert(makeRow({
            id: `00000000-0000-1000-9000-${String(n).padStart(12, "0")}`,
            data_name: `item-${version}`,
            version,
            is_latest: 1,
            workflow_run_id: run,
            job_name: job,
            step_name: step,
            model_id: `model-${run}-${job}-${step}`,
          }));
        }
      }
    }
  }
  catalog.upsert(makeRow({ id: "uuid-no-run", data_name: "log" }));
}

const runKeys = (records: unknown) =>
  (records as DataRecord[])
    .map((r) =>
      `${r.workflowRunId}/${r.jobName}/${r.stepName}/${r.name}@${r.version}`
    )
    .sort();

Deno.test("DataQueryService pushdown: run, job, step, history name and version equalities return the same rows as CEL evaluation (swamp-club#5547)", () => {
  using t = setupTest();
  const { catalog, service } = t;
  seedRunRows(catalog);

  // `|| false` keeps each equality out of the top-level conjuncts, so the
  // second predicate of each pair is evaluated per row with no pushdown.
  const pairs: [string, string][] = [
    ['workflowRunId == "run-a"', '(workflowRunId == "run-a" || false)'],
    ['jobName == "test"', '(jobName == "test" || false)'],
    ['stepName == "lint"', '(stepName == "lint" || false)'],
    ['workflowRunId == ""', '(workflowRunId == "" || false)'],
    [
      'name == "log" && version >= 0',
      '(name == "log" || false) && version >= 0',
    ],
    ["version == 2", "(version == 2 || false)"],
    [
      'workflowRunId == "run-b" && jobName == "test" && stepName == "compile" && name == "log" && version == 21',
      '(workflowRunId == "run-b" || false) && (jobName == "test" || false) && (stepName == "compile" || false) && (name == "log" || false) && (version == 21 || false)',
    ],
    [
      'workflowRunId == "run-a" && isLatest == false',
      '(workflowRunId == "run-a" || false) && isLatest == false',
    ],
  ];
  for (const [pushed, unpushed] of pairs) {
    const expected = runKeys(service.querySync(unpushed));
    assertEquals(runKeys(service.querySync(pushed)), expected, pushed);
  }
  assertEquals(
    runKeys(
      service.querySync(
        'workflowRunId == "run-b" && jobName == "test" && stepName == "compile" && name == "log" && version == 21',
      ),
    ),
    ["run-b/test/compile/log@21"],
  );
  catalog.close();
});

Deno.test("DataQueryService pushdown: the dashboard step-log predicate filters every field in SQL, never reading the whole catalog (swamp-club#5547)", () => {
  using t = setupTest();
  const { catalog, service } = t;
  seedRunRows(catalog);
  const clauses = spyCatalogReads(catalog);

  const rows = service.querySync(
    'workflowRunId == "run-a" && jobName == "build" && stepName == "lint" && name == "log" && version == 5',
    { select: '{"content": content}', limit: 1 },
  );
  assertEquals(rows.length, 1);
  assertEquals(clauses, [
    "workflow_run_id = ? AND job_name = ? AND step_name = ? AND data_name = ? AND version = ?",
  ]);
  catalog.close();
});

Deno.test("DataQueryService pushdown: a latest read pushes run columns but leaves name in CEL (swamp-club#5547)", () => {
  using t = setupTest();
  const { catalog, service } = t;
  seedRunRows(catalog);
  const clauses = spyCatalogReads(catalog);

  assertEquals(
    runKeys(
      service.querySync(
        'workflowRunId == "run-a" && jobName == "test" && stepName == "lint" && name == "item-2"',
      ),
    ),
    ["run-a/test/lint/item-2@2"],
  );
  assertEquals(clauses, [
    "is_latest = ? AND workflow_run_id = ? AND job_name = ? AND step_name = ?",
  ]);
  catalog.close();
});

Deno.test("DataQueryService pushdown: a literal run id and latestRun() are both applied (swamp-club#5547)", async () => {
  using t = setupLatestRunTest();
  const { catalog, service } = t;
  const resolver = resolverOf({ deploy: "run-new" });
  const clauses = spyCatalogReads(catalog);
  assertEquals(
    runIds(
      await service.query(
        'workflowRunId == latestRun("deploy") && workflowRunId == "run-new"',
        { latestRunResolver: resolver.resolve },
      ),
    ),
    ["run-new"],
  );
  assertEquals(
    await service.query(
      'workflowRunId == latestRun("deploy") && workflowRunId == "run-old"',
      { latestRunResolver: resolver.resolve },
    ),
    [],
  );
  assertEquals(clauses, [
    "is_latest = ? AND workflow_run_id = ? AND workflow_run_id = ?",
    "is_latest = ? AND workflow_run_id = ? AND workflow_run_id = ?",
  ]);
  catalog.close();
});

Deno.test("DataQueryService rename forwards: a latest read by the old name scoped to a run still follows the forward (swamp-club#5547)", async () => {
  using t = setupRenameTest();
  const { catalog, service, dataRepo, type, rename } = t;
  const modelId = crypto.randomUUID();
  const runId = crypto.randomUUID();
  const data = Data.create({
    name: "old",
    contentType: "text/plain",
    lifetime: "infinite",
    garbageCollection: 10,
    tags: { type: "resource", modelName: "ingest" },
    ownerDefinition: {
      ownerType: "model-method",
      ownerRef: "test",
      workflowRunId: runId,
    },
  });
  await dataRepo.save(type, modelId, data, new TextEncoder().encode("old"));
  await rename(modelId, "old", "new");
  const clauses = spyCatalogReads(catalog);

  assertEquals(
    names(
      service.querySync(`workflowRunId == "${runId}" && name == "old"`),
    ),
    ["new"],
  );
  assertEquals(clauses.some((c) => c.includes("data_name")), false);
  catalog.close();
});

Deno.test("createQueryEnvironment: a query predicate cannot read the clock", () => {
  const env = createQueryEnvironment();
  for (
    const predicate of [
      'now() > timestamp("2020-01-01T00:00:00Z")',
      'timestamp("2020-01-01T00:00:00Z").format("%F") == "2020-01-01"',
    ]
  ) {
    assertEquals(env.check(predicate).valid, false, predicate);
  }
});

Deno.test("DataQueryService: a predicate or --select calling a function the query environment does not define fails the query instead of matching nothing", async () => {
  using t = setupTest();
  const { catalog, service } = t;
  catalog.upsert(makeRow({ data_name: "x" }));
  const cases: [string, string | undefined, string][] = [
    ['name != "" && nosuchfn() == 1', undefined, "nosuchfn()"],
    ['now() > timestamp("2020-01-01T00:00:00Z")', undefined, "now()"],
    ["name.nosuch() == 1", undefined, "dyn.nosuch()"],
    ["attributes.x.now() == 1", undefined, "dyn.now()"],
    ['name == "x" || nosuchfn()', undefined, "nosuchfn()"],
    ['name != ""', "nosuchfn()", "nosuchfn()"],
  ];
  for (const [predicate, select, overload] of cases) {
    const part = select ? "Invalid --select" : "Invalid query predicate";
    const sync = assertThrows(
      () => service.querySync(predicate, { select }),
      UserError,
      undefined,
      predicate,
    );
    assertStringIncludes(sync.message, part, predicate);
    assertStringIncludes(sync.message, `'${overload}'`, predicate);
    const async = await assertRejects(
      () => service.query(predicate, { select }),
      UserError,
      undefined,
      predicate,
    );
    assertStringIncludes(async.message, `'${overload}'`, predicate);
  }
  catalog.close();
});

Deno.test("DataQueryService: dyn predicates and selects that evaluate today still type-check", () => {
  using t = setupTest();
  const { catalog, service } = t;
  catalog.upsert(makeRow({ data_name: "x" }));
  for (
    const predicate of [
      'name == "x" && size(name) == 1',
      'dyn(name) == 1 || name == "x"',
      'null != name && name in [1, "x"]',
      'tags["k"] == "v" || attributes.a.b == 1 || name == "x"',
      'string(version) == "1" && name == "x"',
      'name.startsWith("x") && [1, 2].exists(n, n == 2)',
    ]
  ) {
    assertEquals(
      (service.querySync(predicate) as DataRecord[]).map((r) => r.name),
      ["x"],
      predicate,
    );
  }
  assertEquals(service.querySync('name == "x"', { select: "size(name)" }), [
    1,
  ]);
  catalog.close();
});

Deno.test("DataQueryService: a mismatched, zero-dividing or non-bool predicate fails the query on an empty and a populated catalog", async () => {
  using t = setupTest();
  const { catalog, service } = t;
  const cases: [string, string | undefined, string][] = [
    ["name == 5", undefined, "string == int"],
    ['size > "a"', undefined, "double > string"],
    ["name.startsWith(1)", undefined, "string.startsWith(int)"],
    ["1/0", undefined, "division by zero"],
    ["name", undefined, "must evaluate to bool, not string"],
    ['name == "x"', "size + 1", "double + int"],
  ];
  for (const populated of [false, true]) {
    if (populated) catalog.upsert(makeRow({ data_name: "x" }));
    for (const [predicate, select, reason] of cases) {
      for (
        const run of [
          () => Promise.resolve(service.querySync(predicate, { select })),
          () => service.query(predicate, { select }),
          () => service.queryPage(predicate, { select }),
        ]
      ) {
        await assertRejects(async () => await run(), UserError, reason);
      }
    }
  }
  catalog.close();
});

Deno.test("QUERY_FIELD_TYPES: a record's values have the declared types", () => {
  using t = setupTest();
  const { catalog, service } = t;
  catalog.upsert(makeRow({ data_name: "x" }));
  const [record] = service.querySync('name == "x"') as DataRecord[];
  const values: Record<string, unknown> = {
    ...record,
    ns: record.namespace,
    behaviorName: record.modelName,
  };
  const runtimeTypes: Record<string, string> = {
    string: "string",
    double: "number",
    bool: "boolean",
    "map<string, string>": "object",
  };
  for (const [field, type] of Object.entries(QUERY_FIELD_TYPES)) {
    if (type === "dyn") continue;
    assertEquals(typeof values[field], runtimeTypes[type], field);
  }
  catalog.close();
});

function setupYieldingTest(sliceMs = 0): {
  catalog: CatalogStore;
  service: DataQueryService;
  dir: string;
} & Disposable {
  const dir = Deno.makeTempDirSync({ prefix: "swamp-query-yield-test-" });
  const catalog = new CatalogStore(join(dir, ".swamp", "data", "_catalog.db"));
  catalog.markPopulated();
  const dataRepo = new FileSystemUnifiedDataRepository(dir, undefined, catalog);
  const service = new DataQueryService(catalog, dataRepo, {
    matchSliceMs: sliceMs,
  });
  return { catalog, service, dir, ...cleanupOnDispose(catalog, dir) };
}

function seedItems(catalog: CatalogStore, count: number): void {
  for (let i = 0; i < count; i++) {
    catalog.upsert(
      makeRow({ data_name: `item-${i}`, id: crypto.randomUUID() }),
    );
  }
}

/** the order a timer set before the query and the query itself finish in */
async function timerOrder(
  service: DataQueryService,
  predicate: string,
): Promise<string[]> {
  const order: string[] = [];
  const timer = new Promise<void>((resolve) =>
    setTimeout(() => {
      order.push("timer");
      resolve();
    }, 0)
  );
  await service.query(predicate, { select: "name" });
  order.push("query");
  await timer;
  return order;
}

Deno.test("DataQueryService.query: a broad query yields the event loop while it walks the catalog", async () => {
  using t = setupYieldingTest();
  seedItems(t.catalog, 50);
  assertEquals(await timerOrder(t.service, 'name != ""'), ["timer", "query"]);

  // the same walk without a slice to give up holds the loop to the end
  using unyielding = setupYieldingTest(Infinity);
  seedItems(unyielding.catalog, 50);
  assertEquals(await timerOrder(unyielding.service, 'name != ""'), [
    "query",
    "timer",
  ]);
});

Deno.test("DataQueryService.query: a broad query without select yields through hydration and returns every match", async () => {
  using t = setupYieldingTest();
  seedItems(t.catalog, 20);
  const order: string[] = [];
  const timer = new Promise<void>((resolve) =>
    setTimeout(() => {
      order.push("timer");
      resolve();
    }, 0)
  );
  const results = await t.service.query('name != ""') as DataRecord[];
  order.push("query");
  await timer;
  assertEquals(order, ["timer", "query"]);
  assertEquals(results.length, 20);
});

Deno.test("DataQueryService.query: writes landing while a query walks leave its result as the catalog stood when it began", async () => {
  // past one page, so the walk reads the catalog again after the writes
  using t = setupYieldingTest(Infinity);
  const count = ITERATE_PAGE_SIZE + 20;
  seedItems(t.catalog, count);
  t.catalog.upsert(makeRow({ data_name: "flip", id: crypto.randomUUID() }));
  const select = 'name + "@" + string(version)';
  const before = (t.service.querySync('name != ""', { select }) as string[])
    .sort();

  // the writes a serve request would make while the walk yields
  let wrote = false;
  spyRowSources(t.catalog, (source) => {
    const original = source.iterateFiltered.bind(source);
    source.iterateFiltered = function* (where, params) {
      for (const row of original(where, params)) {
        yield row;
        if (wrote) continue;
        wrote = true;
        t.catalog.upsertNewVersion(
          makeRow({ data_name: "flip", id: crypto.randomUUID(), version: 2 }),
        );
        // replaced, so its rowid moves past the rows still to be read
        t.catalog.upsert(
          makeRow({ data_name: "item-0", id: crypto.randomUUID(), size: 9 }),
        );
        t.catalog.removeVersion(
          "",
          "test-model",
          "model-001",
          `item-${count - 1}`,
          1,
          computeLatestFlags,
        );
        t.catalog.upsert(
          makeRow({ data_name: "added", id: crypto.randomUUID() }),
        );
      }
    };
  });
  const during = await t.service.query('name != ""', { select }) as string[];
  assert(wrote);
  assertEquals(during.slice().sort(), before);

  const after = await t.service.query('name != ""', { select }) as string[];
  assert(after.includes("flip@2"));
  assert(!after.includes("flip@1"));
  assert(!after.includes(`item-${count - 1}@1`));
  assert(after.includes("added@1"));
});

Deno.test("DataQueryService.query: a walk that fails mid-catalog surfaces its own error and releases the snapshot", async () => {
  using t = setupYieldingTest();
  seedItems(t.catalog, 10);
  spyRowSources(t.catalog, (source) => {
    const original = source.iterateFiltered.bind(source);
    source.iterateFiltered = function* (where, params) {
      let read = 0;
      for (const row of original(where, params)) {
        if (++read > 3) throw new Error("catalog page unreadable");
        yield row;
      }
    };
  });
  await assertRejects(
    () => t.service.query('name != ""', { select: "name" }),
    Error,
    "catalog page unreadable",
  );
  assertEquals(t.catalog.snapshotConnections, { open: 0, idle: 1 });
});

Deno.test("DataQueryService.query: a query its limit stops early releases the snapshot", async () => {
  using t = setupYieldingTest();
  seedItems(t.catalog, 10);
  const results = await t.service.query('name != ""', {
    select: "name",
    limit: 2,
  });
  assertEquals(results.length, 2);
  assertEquals(t.catalog.snapshotConnections, { open: 0, idle: 1 });
});

Deno.test("DataQueryService.query: past the open-snapshot cap a query reads the live catalog, records it, and returns every match", async () => {
  await withCapturedSpans(async (spans) => {
    using t = setupYieldingTest();
    seedItems(t.catalog, 10);
    const held = Array.from(
      { length: MAX_OPEN_SNAPSHOTS },
      () => t.catalog.openReadSnapshot(),
    );
    try {
      const results = await withSpan(
        "test.capped",
        {},
        () => t.service.query('name != ""', { select: "name" }),
      );
      assertEquals(results.length, 10);
      assertEquals(
        findSpan(spans, "test.capped").attributes[
          "swamp.data.query.catalog_read"
        ],
        "live",
      );
    } finally {
      for (const snapshot of held) snapshot?.[Symbol.dispose]();
    }
    await withSpan(
      "test.snapshot",
      {},
      () => t.service.query('name != ""', { select: "name" }),
    );
    assertEquals(
      findSpan(spans, "test.snapshot").attributes[
        "swamp.data.query.catalog_read"
      ],
      "snapshot",
    );
  });
});

Deno.test("DataQueryService.query: an in-memory catalog answers as querySync does, without a snapshot", async () => {
  const dir = Deno.makeTempDirSync({ prefix: "swamp-query-memory-test-" });
  const catalog = new CatalogStore(":memory:");
  using _cleanup = cleanupOnDispose(catalog, dir);
  catalog.markPopulated();
  seedItems(catalog, 10);
  const service = new DataQueryService(
    catalog,
    new FileSystemUnifiedDataRepository(dir, undefined, catalog),
    { matchSliceMs: 0 },
  );
  assertEquals(
    await service.query('name != ""', { select: "name" }),
    service.querySync('name != ""', { select: "name" }),
  );
  assertEquals(catalog.snapshotConnections, { open: 0, idle: 0 });
});

Deno.test("DataQueryService.query: a broad query arriving during a WAL drain waits for the open snapshot without holding the event loop", async () => {
  await withCapturedSpans(async (spans) => {
    const dir = Deno.makeTempDirSync({ prefix: "swamp-query-drain-test-" });
    const dbPath = join(dir, ".swamp", "data", "_catalog.db");
    const catalog = new CatalogStore(dbPath, { walDrainBytes: 64 * 1024 });
    using _cleanup = cleanupOnDispose(catalog, dir);
    catalog.markPopulated();
    seedItems(catalog, 100);
    const service = new DataQueryService(
      catalog,
      new FileSystemUnifiedDataRepository(dir, undefined, catalog),
      { matchSliceMs: 0 },
    );
    const openBefore: number[] = [];
    const openReadSnapshot = catalog.openReadSnapshot.bind(catalog);
    catalog.openReadSnapshot = () => {
      openBefore.push(catalog.snapshotConnections.open);
      return openReadSnapshot();
    };

    // a broad query paused mid-walk, while writes take the WAL past the
    // threshold
    const held = await catalog.acquireReadSnapshot();
    assert(held);
    let n = 0;
    while (n < 10 || Deno.statSync(`${dbPath}-wal`).size <= 64 * 1024) {
      catalog.upsert(
        makeRow({
          data_name: `grown-${n++}`,
          id: crypto.randomUUID(),
          tags: JSON.stringify({ type: "resource", pad: "x".repeat(2000) }),
        }),
      );
    }

    const order: string[] = [];
    const drained = withSpan(
      "test.drained",
      {},
      () => service.query('name != ""', { select: "name" }),
    ).then((results) => {
      order.push("query");
      return results;
    });
    setTimeout(() => order.push("timer"), 0);
    setTimeout(() => {
      order.push("release");
      held[Symbol.dispose]();
    }, 0);
    const results = await drained;

    assertEquals(order, ["timer", "release", "query"]);
    assertEquals(
      openBefore,
      [0, 0],
      "the query opened after the held one left",
    );
    assertEquals(results.length, 100 + n);
    const waited = findSpan(spans, "test.drained").attributes[
      "swamp.data.query.snapshot_wait_ms"
    ];
    assertEquals(typeof waited, "number");
  });
});

function occupyLoop(ms: number): void {
  const until = performance.now() + ms;
  while (performance.now() < until) {
    // busy-wait
  }
}

function recordRows(catalog: CatalogStore, events: string[]): void {
  spyRowSources(catalog, (source) => {
    const original = source.iterateFiltered.bind(source);
    source.iterateFiltered = function* (where, params) {
      for (const row of original(where, params)) {
        events.push("row");
        yield row;
      }
    };
  });
}

// far longer than any platform's idle turn, so each one reads as other work
const TASK_MS = 60;

function queueTasks(count: number, events: string[]): Promise<void> {
  return new Promise((resolve) => {
    const run = (left: number) => {
      if (left === 0) return resolve();
      setTimeout(() => {
        occupyLoop(TASK_MS);
        events.push("task");
        run(left - 1);
      }, 0);
    };
    run(count);
  });
}

function setupDrainTest(): ReturnType<typeof setupYieldingTest> {
  const t = setupYieldingTest();
  const service = new DataQueryService(
    t.catalog,
    new FileSystemUnifiedDataRepository(t.dir, undefined, t.catalog),
    { matchSliceMs: 0, matchYieldCapMs: 10_000 },
  );
  return { ...t, service };
}

Deno.test("DataQueryService.query: between slices a broad query waits for queued work to run before it takes its next row", async () => {
  using t = setupDrainTest();
  seedItems(t.catalog, 5);
  // an idle query measures the platform timer this test judges idle by
  await t.service.query('name != ""', { select: "name" });
  const events: string[] = [];
  recordRows(t.catalog, events);

  const tasks = queueTasks(3, events);
  const results = await t.service.query('name != ""', { select: "name" });
  await tasks;

  assertEquals(results.length, 5);
  assertEquals(events.slice(0, 5), ["row", "task", "task", "task", "row"]);
});

Deno.test("DataQueryService.query: a broad query that starts while queued work runs still lets it go first", async () => {
  using t = setupDrainTest();
  seedItems(t.catalog, 5);
  await t.service.query('name != ""', { select: "name" });
  const events: string[] = [];
  recordRows(t.catalog, events);

  let query: Promise<unknown[]> | undefined;
  const tasks = new Promise<void>((resolve) => {
    setTimeout(() => {
      occupyLoop(TASK_MS);
      events.push("task");
      query = t.service.query('name != ""', { select: "name" });
      queueTasks(2, events).then(resolve);
    }, 0);
  });
  await tasks;
  const results = await query!;

  assertEquals(results.length, 5);
  assertEquals(events.slice(0, 5), ["task", "row", "task", "task", "row"]);
});

Deno.test("DataQueryService.query: under queued work that never ends a broad query still finishes", async () => {
  using t = setupYieldingTest();
  seedItems(t.catalog, 3);
  await t.service.query('name != ""', { select: "name" });
  const events: string[] = [];
  recordRows(t.catalog, events);

  let done = false;
  const endless = new Promise<void>((resolve) => {
    const run = () =>
      setTimeout(() => {
        if (done) return resolve();
        occupyLoop(TASK_MS);
        events.push("task");
        run();
      }, 0);
    run();
  });
  const results = await t.service.query('name != ""', { select: "name" });
  done = true;
  await endless;

  assertEquals(results.length, 3);
  assertEquals(events.filter((event) => event === "row").length, 3);
  assert(events.filter((event) => event === "task").length > 0);
});

Deno.test("DataQueryService.findRunArtifactOwners: returns the owners of a data name under a behavior name in the repository's own namespace", async () => {
  using t = setupTest();
  const { catalog, service } = t;
  catalog.upsert(makeRow({ model_name: "build", model_id: "id-local" }));
  catalog.upsert(
    makeRow({ model_name: "build", model_id: "id-peer", namespace: "peer" }),
  );
  catalog.upsert(
    makeRow({ model_name: "build", model_id: "id-other", data_name: "log" }),
  );

  assertEquals(await service.findRunArtifactOwners("build", "my-data"), [
    { modelType: "test-model", modelId: "id-local" },
  ]);
  assertEquals(await service.findRunArtifactOwners("build", "absent"), []);
});

Deno.test("DataQueryService.findRunArtifactOwners: an unpopulated catalog is backfilled before it answers", async () => {
  const dir = Deno.makeTempDirSync({ prefix: "swamp-query-run-owners-" });
  const catalog = new CatalogStore(join(dir, ".swamp", "data", "_catalog.db"));
  using _cleanup = cleanupOnDispose(catalog, dir);
  const nameDir = join(
    dir,
    ".swamp",
    "data",
    "test-model",
    "model-001",
    "result",
  );
  ensureDirSync(join(nameDir, "1"));
  Deno.writeTextFileSync(join(nameDir, "1", "raw"), "{}");
  Deno.writeTextFileSync(
    join(nameDir, "1", "metadata.yaml"),
    stringifyYaml({
      name: "result",
      id: "00000000-0000-1000-8000-000000000001",
      version: 1,
      contentType: "application/json",
      lifetime: "infinite",
      garbageCollection: 10,
      streaming: false,
      tags: { type: "resource", specName: "result", modelName: "build" },
      ownerDefinition: { ownerType: "model-method", ownerRef: "test" },
      createdAt: "2026-01-01T00:00:00.000Z",
    }),
  );
  Deno.writeTextFileSync(join(nameDir, "latest"), "1");
  const dataRepo = new FileSystemUnifiedDataRepository(dir, undefined, catalog);
  const service = new DataQueryService(catalog, dataRepo);

  assertEquals(await service.findRunArtifactOwners("build", "result"), [
    { modelType: "test-model", modelId: "model-001" },
  ]);
  assertEquals(catalog.isPopulated(), true);
});

function seedSpecCollision(catalog: CatalogStore): void {
  catalog.upsert(makeRow({
    type_normalized: "@ns/workers",
    model_id: "model-a",
    model_name: "workers-a",
    data_name: "run-1",
    spec_name: "run",
    id: "uuid-run",
  }));
  catalog.upsert(makeRow({
    type_normalized: "@ns/workers",
    model_id: "model-b",
    model_name: "workers-b",
    data_name: "run-1",
    spec_name: "host",
    id: "uuid-host",
  }));
}

Deno.test("DataQueryService.queryPage: reports a name held under two specs, before a select drops specName", async () => {
  using t = setupTest();
  seedSpecCollision(t.catalog);

  const page = await t.service.queryPage(
    'modelType == "@ns/workers" && name == "run-1"',
    { select: "name" },
  );

  assertEquals(page.results, ["run-1", "run-1"]);
  assertEquals(page.specCollisions, [{
    name: "run-1",
    specs: [
      { specName: "host", modelNames: ["workers-b"] },
      { specName: "run", modelNames: ["workers-a"] },
    ],
  }]);
});

Deno.test("DataQueryService.queryPage: no collision without a name condition, with a spec condition, or for a history read", async () => {
  using t = setupTest();
  seedSpecCollision(t.catalog);

  for (
    const predicate of [
      'modelType == "@ns/workers"',
      'modelType == "@ns/workers" && name == "run-1" && specName == "run"',
      'modelType == "@ns/workers" && name == "run-1" && version >= 0',
    ]
  ) {
    const page = await t.service.queryPage(predicate, { select: "name" });
    assertEquals(page.results.length > 0, true, predicate);
    assertEquals(page.specCollisions, undefined, predicate);
  }
});

Deno.test("DataQueryService.queryPage: a record include rejects is never counted", async () => {
  using t = setupTest();
  seedSpecCollision(t.catalog);

  const page = await t.service.queryPage('name == "run-1"', {
    select: "name",
    include: (record) => Promise.resolve(record.modelName !== "workers-b"),
  });

  assertEquals(page.results, ["run-1"]);
  assertEquals(page.specCollisions, undefined);
});

Deno.test("assertDataQueryArguments: refuses what query() refuses without resolvers, in the same words", async () => {
  using t = setupTest();
  const cases: [string, string?][] = [
    ["name == 5"],
    ["name =="],
    ["nosuch == 5"],
    ["name"],
    ["now() > createdAt"],
    ['workflowRunId == latestRun("w")'],
    ['model("m") && name == 5'],
    ["isLatest", 'latestRun("w")'],
    ["isLatest", 'behavior("b")'],
    ["isLatest", "name + 5"],
    ["isLatest", "name +"],
    ["nosuch == 5", "name +"],
  ];
  for (const [predicate, select] of cases) {
    const expected = await assertRejects(() =>
      t.service.query(predicate, { select })
    ) as Error;
    const actual = assertThrows(() =>
      assertDataQueryArguments(createQueryEnvironment(), { predicate, select })
    ) as Error;
    assertEquals(actual.message, expected.message, `${predicate} | ${select}`);
  }
  for (
    const [predicate, select] of [["size > 1", "[name] + [size]"], ["true", ""]]
  ) {
    await t.service.query(predicate, { select });
    assertDataQueryArguments(createQueryEnvironment(), { predicate, select });
  }
});
