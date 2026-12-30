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

import { setRefusedDefinitions } from "./refused_definitions.ts";
import {
  assert,
  assertEquals,
  assertLess,
  assertRejects,
  assertStringIncludes,
  assertThrows,
} from "@std/assert";
import { dirname, fromFileUrl, join } from "@std/path";
import { DatabaseSync } from "node:sqlite";
import {
  CATALOG_COLUMNS,
  CATALOG_SCHEMA_VERSION,
  type CatalogRow,
  CatalogSnapshotClosedError,
  CatalogStore,
  DROP_BATCH_ROWS,
  ITERATE_PAGE_SIZE,
  MAX_IDLE_SNAPSHOTS,
  MAX_OPEN_SNAPSHOTS,
  OWNERS_BY_MODEL_NAME_SQL,
  PENDING_ROWS_SQL,
  type RenameForwardRow,
  SPEC_LATEST_ROWS,
  SPEC_STEP_LATEST_ROWS,
} from "./catalog_store.ts";
import { computeLatestFlags } from "../../domain/data/data_query_service.ts";
import { SharedDatastoreWriteTracker } from "./shared_datastore_write_tracker.ts";

function makeTempDb(): Disposable & { path: string } {
  const dir = Deno.makeTempDirSync({ prefix: "swamp-catalog-test-" });
  return {
    path: join(dir, "_catalog.db"),
    [Symbol.dispose]() {
      try {
        Deno.removeSync(dir, { recursive: true });
      } catch (error) {
        // Windows refuses while V8 still holds the SQLite handle.
        if (Deno.build.os !== "windows") throw error;
      }
    },
  };
}

function makeRow(overrides: Partial<CatalogRow> = {}): CatalogRow {
  return {
    namespace: "",
    type_normalized: "test-model",
    model_id: "model-001",
    data_name: "my-data",
    id: "data-uuid-001",
    version: 1,
    is_latest: 1,
    model_name: "test-model-name",
    spec_name: "result",
    data_type: "resource",
    content_type: "application/json",
    lifetime: "infinite",
    garbage_collection: "10",
    lifecycle: "active",
    owner_type: "model-method",
    owner_ref: "",
    workflow_run_id: "",
    workflow_name: "",
    job_name: "",
    step_name: "",
    source: "",
    streaming: 0,
    size: 256,
    created_at: "2026-01-01T00:00:00.000Z",
    tags: '{"type":"resource","specName":"result"}',
    ...overrides,
    is_step_latest: overrides.is_step_latest ?? overrides.is_latest ?? 1,
  };
}

Deno.test("CatalogStore: creates schema on construction", () => {
  using tempDb = makeTempDb();
  const dbPath = tempDb.path;
  const store = new CatalogStore(dbPath);
  assertEquals(store.count(), 0);
  store.close();
});

Deno.test("CatalogStore: upsert and iterate round-trip", () => {
  using tempDb = makeTempDb();
  const dbPath = tempDb.path;
  const store = new CatalogStore(dbPath);

  const row = makeRow();
  store.upsert(row);

  const rows = [...store.iterate()];
  assertEquals(rows.length, 1);
  assertEquals(rows[0].data_name, "my-data");
  assertEquals(rows[0].model_name, "test-model-name");
  assertEquals(rows[0].version, 1);
  assertEquals(rows[0].size, 256);
  store.close();
});

Deno.test("CatalogStore: upsert keeps separate rows for distinct versions", () => {
  using tempDb = makeTempDb();
  const dbPath = tempDb.path;
  const store = new CatalogStore(dbPath);

  store.upsert(makeRow({ version: 1, size: 100, is_latest: 0 }));
  store.upsert(makeRow({ version: 2, size: 200, is_latest: 1 }));

  const rows = [...store.iterate()];
  assertEquals(rows.length, 2);
  assertEquals(rows.map((r) => r.version).sort(), [1, 2]);
  const latest = rows.find((r) => r.is_latest === 1)!;
  assertEquals(latest.version, 2);
  assertEquals(latest.size, 200);
  store.close();
});

Deno.test("CatalogStore: upsert replaces row at same (type, model, name, version)", () => {
  using tempDb = makeTempDb();
  const dbPath = tempDb.path;
  const store = new CatalogStore(dbPath);

  store.upsert(makeRow({ version: 1, size: 100 }));
  store.upsert(makeRow({ version: 1, size: 999 }));

  const rows = [...store.iterate()];
  assertEquals(rows.length, 1);
  assertEquals(rows[0].size, 999);
  store.close();
});

Deno.test("CatalogStore: upsertNewVersion clears is_latest on prior rows", () => {
  using tempDb = makeTempDb();
  const dbPath = tempDb.path;
  const store = new CatalogStore(dbPath);

  store.upsertNewVersion(makeRow({ version: 1 }));
  store.upsertNewVersion(makeRow({ version: 2 }));
  store.upsertNewVersion(makeRow({ version: 3 }));

  const rows = [...store.iterate()];
  assertEquals(rows.length, 3);
  const latestRows = rows.filter((r) => r.is_latest === 1);
  assertEquals(latestRows.length, 1);
  assertEquals(latestRows[0].version, 3);
  store.close();
});

Deno.test("CatalogStore: upsertNewVersion ignores is_latest on input row", () => {
  using tempDb = makeTempDb();
  const dbPath = tempDb.path;
  const store = new CatalogStore(dbPath);

  // Caller passes is_latest: 0 but the method always records the incoming
  // row as latest and clears any prior latest.
  store.upsertNewVersion(makeRow({ version: 1, is_latest: 0 }));

  const rows = [...store.iterate()];
  assertEquals(rows.length, 1);
  assertEquals(rows[0].is_latest, 1);
  store.close();
});

Deno.test("CatalogStore: upsertNewVersion does not touch unrelated data names", () => {
  using tempDb = makeTempDb();
  const dbPath = tempDb.path;
  const store = new CatalogStore(dbPath);

  store.upsertNewVersion(makeRow({ data_name: "alpha", version: 1 }));
  store.upsertNewVersion(makeRow({ data_name: "beta", version: 1 }));
  store.upsertNewVersion(makeRow({ data_name: "alpha", version: 2 }));

  const rows = [...store.iterate()];
  assertEquals(rows.length, 3);
  const alphaLatest = rows.find(
    (r) => r.data_name === "alpha" && r.is_latest === 1,
  );
  const betaLatest = rows.find(
    (r) => r.data_name === "beta" && r.is_latest === 1,
  );
  assertEquals(alphaLatest?.version, 2);
  assertEquals(betaLatest?.version, 1);
  store.close();
});

function flagsByVersion(store: CatalogStore): string[] {
  return [...store.iterate()]
    .sort((a, b) => a.version - b.version)
    .map((r) => `${r.version}:${r.is_latest}:${r.is_step_latest}`);
}

Deno.test("CatalogStore: upsertNewVersion keeps one latest across workflow steps and a step latest per step", () => {
  using tempDb = makeTempDb();
  const dbPath = tempDb.path;
  const store = new CatalogStore(dbPath);

  store.upsertNewVersion(
    makeRow({ version: 1, step_name: "step-a" }),
  );
  store.upsertNewVersion(
    makeRow({ version: 2, step_name: "step-b" }),
  );

  // only v2 is latest; both stay their step's latest so findBySpec still sees
  // each step's output
  assertEquals(flagsByVersion(store), ["1:0:1", "2:1:1"]);
  assertEquals(store.countDuplicateLatest(), 0);
  store.close();
});

Deno.test("CatalogStore: upsertNewVersion three steps across jobs leave one latest", () => {
  using tempDb = makeTempDb();
  const dbPath = tempDb.path;
  const store = new CatalogStore(dbPath);

  store.upsertNewVersion(makeRow({ version: 1, step_name: "s1" }));
  store.upsertNewVersion(makeRow({ version: 2, step_name: "s2" }));
  store.upsertNewVersion(makeRow({ version: 3, step_name: "s3" }));

  assertEquals(flagsByVersion(store), ["1:0:1", "2:0:1", "3:1:1"]);
  store.close();
});

Deno.test("CatalogStore: upsertNewVersion clears is_latest within same step_name", () => {
  using tempDb = makeTempDb();
  const dbPath = tempDb.path;
  const store = new CatalogStore(dbPath);

  store.upsertNewVersion(
    makeRow({ version: 1, step_name: "step-a" }),
  );
  store.upsertNewVersion(
    makeRow({ version: 2, step_name: "step-a" }),
  );

  const rows = [...store.iterate()];
  assertEquals(rows.length, 2);
  const latestRows = rows.filter((r) => r.is_latest === 1);
  assertEquals(latestRows.length, 1);
  assertEquals(latestRows[0].version, 2);
  store.close();
});

Deno.test("CatalogStore: upsertNewVersion model-method demotes all step_names", () => {
  using tempDb = makeTempDb();
  const dbPath = tempDb.path;
  const store = new CatalogStore(dbPath);

  store.upsertNewVersion(
    makeRow({ version: 1, step_name: "step-a" }),
  );
  store.upsertNewVersion(
    makeRow({ version: 2, step_name: "step-b" }),
  );
  store.upsertNewVersion(
    makeRow({ version: 3, step_name: "" }),
  );

  const rows = [...store.iterate()];
  assertEquals(rows.length, 3);
  const latestRows = rows.filter((r) => r.is_latest === 1);
  assertEquals(latestRows.length, 1);
  assertEquals(latestRows[0].version, 3);
  assertEquals(latestRows[0].step_name, "");
  assertEquals(flagsByVersion(store), ["1:0:0", "2:0:0", "3:1:1"]);
  store.close();
});

Deno.test("CatalogStore: upsertNewVersion workflow step demotes model-method rows", () => {
  using tempDb = makeTempDb();
  const dbPath = tempDb.path;
  const store = new CatalogStore(dbPath);

  store.upsertNewVersion(
    makeRow({ version: 1, step_name: "" }),
  );
  store.upsertNewVersion(
    makeRow({ version: 2, step_name: "approve" }),
  );

  const rows = [...store.iterate()];
  assertEquals(rows.length, 2);
  const latestRows = rows.filter((r) => r.is_latest === 1);
  assertEquals(latestRows.length, 1);
  assertEquals(latestRows[0].version, 2);
  assertEquals(latestRows[0].step_name, "approve");
  assertEquals(flagsByVersion(store), ["1:0:0", "2:1:1"]);
  store.close();
});

Deno.test("CatalogStore: upsertNewVersion workflow step does not demote other steps' step latest", () => {
  using tempDb = makeTempDb();
  const dbPath = tempDb.path;
  const store = new CatalogStore(dbPath);

  store.upsertNewVersion(makeRow({ version: 1, step_name: "step-a" }));
  store.upsertNewVersion(makeRow({ version: 2, step_name: "step-b" }));
  store.upsertNewVersion(makeRow({ version: 3, step_name: "step-a" }));

  assertEquals(flagsByVersion(store), ["1:0:0", "2:0:1", "3:1:1"]);
  store.close();
});

Deno.test("CatalogStore: upsertNewVersion out-of-order promotion from parallel steps keeps the highest version latest", () => {
  using tempDb = makeTempDb();
  const dbPath = tempDb.path;
  const store = new CatalogStore(dbPath);

  // Parallel steps allocate v1 and v2, then promote in reverse order.
  store.upsertNewVersion(makeRow({ version: 2, step_name: "step-b" }));
  store.upsertNewVersion(makeRow({ version: 1, step_name: "step-a" }));

  assertEquals(flagsByVersion(store), ["1:0:1", "2:1:1"]);
  store.close();
});

Deno.test("CatalogStore: upsertNewVersion lower step write below a model-method latest stays unflagged", () => {
  using tempDb = makeTempDb();
  const dbPath = tempDb.path;
  const store = new CatalogStore(dbPath);

  store.upsertNewVersion(makeRow({ version: 2, step_name: "" }));
  store.upsertNewVersion(makeRow({ version: 1, step_name: "step-a" }));

  assertEquals(flagsByVersion(store), ["1:0:0", "2:1:1"]);
  store.close();
});

Deno.test("CatalogStore: upsertNewVersion lower model-method write below a step latest stays unflagged", () => {
  using tempDb = makeTempDb();
  const dbPath = tempDb.path;
  const store = new CatalogStore(dbPath);

  store.upsertNewVersion(makeRow({ version: 2, step_name: "step-a" }));
  store.upsertNewVersion(makeRow({ version: 1, step_name: "" }));

  assertEquals(flagsByVersion(store), ["1:0:0", "2:1:1"]);
  store.close();
});

Deno.test("CatalogStore: upsertNewVersion ignores a higher unpromoted deferred row", () => {
  using tempDb = makeTempDb();
  const dbPath = tempDb.path;
  const store = new CatalogStore(dbPath);

  // A deferred write lands with both flags 0 until it is promoted.
  store.upsert(
    makeRow({ version: 2, step_name: "step-b", is_latest: 0 }),
  );
  store.upsertNewVersion(makeRow({ version: 1, step_name: "step-a" }));
  assertEquals(flagsByVersion(store), ["1:1:1", "2:0:0"]);

  store.upsertNewVersion(makeRow({ version: 2, step_name: "step-b" }));
  assertEquals(flagsByVersion(store), ["1:0:1", "2:1:1"]);
  store.close();
});

Deno.test("CatalogStore: upsertNewVersion re-upserting the latest keeps its flags", () => {
  using tempDb = makeTempDb();
  const dbPath = tempDb.path;
  const store = new CatalogStore(dbPath);

  store.upsertNewVersion(makeRow({ version: 1, step_name: "step-a" }));
  store.upsertNewVersion(makeRow({ version: 2, step_name: "step-b" }));
  store.upsertNewVersion(
    makeRow({ version: 2, step_name: "step-b", size: 999 }),
  );

  assertEquals(flagsByVersion(store), ["1:0:1", "2:1:1"]);
  store.close();
});

Deno.test("CatalogStore: upsertNewVersion model-method after workflow steps demotes all", () => {
  using tempDb = makeTempDb();
  const dbPath = tempDb.path;
  const store = new CatalogStore(dbPath);

  store.upsertNewVersion(
    makeRow({ version: 1, step_name: "" }),
  );
  store.upsertNewVersion(
    makeRow({ version: 2, step_name: "step-a" }),
  );
  store.upsertNewVersion(
    makeRow({ version: 3, step_name: "step-b" }),
  );
  store.upsertNewVersion(
    makeRow({ version: 4, step_name: "" }),
  );

  const rows = [...store.iterate()];
  assertEquals(rows.length, 4);
  const latestRows = rows.filter((r) => r.is_latest === 1);
  assertEquals(latestRows.length, 1);
  assertEquals(latestRows[0].version, 4);
  assertEquals(latestRows[0].step_name, "");
  assertEquals(flagsByVersion(store), ["1:0:0", "2:0:0", "3:0:0", "4:1:1"]);
  store.close();
});

Deno.test("CatalogStore: removeVersion deletes a single version row", () => {
  using tempDb = makeTempDb();
  const dbPath = tempDb.path;
  const store = new CatalogStore(dbPath);

  store.upsertNewVersion(makeRow({ version: 1 }));
  store.upsertNewVersion(makeRow({ version: 2 }));
  store.upsertNewVersion(makeRow({ version: 3 }));

  store.removeVersion(
    "",
    "test-model",
    "model-001",
    "my-data",
    2,
    computeLatestFlags,
  );

  const rows = [...store.iterate()];
  assertEquals(rows.length, 2);
  assertEquals(rows.map((r) => r.version).sort(), [1, 3]);
  store.close();
});

Deno.test("CatalogStore: remove deletes every version of a data name", () => {
  using tempDb = makeTempDb();
  const dbPath = tempDb.path;
  const store = new CatalogStore(dbPath);

  store.upsertNewVersion(makeRow({ version: 1 }));
  store.upsertNewVersion(makeRow({ version: 2 }));
  store.upsertNewVersion(makeRow({ version: 3 }));

  store.remove("", "test-model", "model-001", "my-data");

  assertEquals(store.count(), 0);
  store.close();
});

Deno.test("CatalogStore: remove deletes row", () => {
  using tempDb = makeTempDb();
  const dbPath = tempDb.path;
  const store = new CatalogStore(dbPath);

  store.upsert(makeRow());
  assertEquals(store.count(), 1);

  store.remove("", "test-model", "model-001", "my-data");
  assertEquals(store.count(), 0);
  assertEquals([...store.iterate()].length, 0);
  store.close();
});

Deno.test("CatalogStore: remove nonexistent row is a no-op", () => {
  using tempDb = makeTempDb();
  const dbPath = tempDb.path;
  const store = new CatalogStore(dbPath);

  store.remove("", "nonexistent", "nope", "nothing");
  assertEquals(store.count(), 0);
  store.close();
});

Deno.test("CatalogStore: isPopulated and markPopulated lifecycle", () => {
  using tempDb = makeTempDb();
  const dbPath = tempDb.path;
  const store = new CatalogStore(dbPath);

  assertEquals(store.isPopulated(), false);
  store.markPopulated();
  assertEquals(store.isPopulated(), true);
  store.close();
});

Deno.test("CatalogStore.wasPopulated: set by a population, kept by an invalidation", () => {
  using tempDb = makeTempDb();
  const store = new CatalogStore(tempDb.path);
  try {
    assertEquals(store.wasPopulated(), false);

    const generation = store.generation();
    store.invalidate();
    store.markPopulated(generation);
    assertEquals(
      store.wasPopulated(),
      false,
      "a population an invalidation overtook does not count",
    );

    store.markPopulated(store.generation());
    assertEquals(store.wasPopulated(), true);
    store.invalidate();
    assertEquals(store.isPopulated(), false);
    assertEquals(store.wasPopulated(), true);
  } finally {
    store.close();
  }
});

Deno.test("CatalogStore.wasPopulated: an invalidation by a binary that predates it breaks it for good", () => {
  using tempDb = makeTempDb();
  const store = new CatalogStore(tempDb.path);
  try {
    store.markPopulated(store.generation());
    store.clearRows(() => false);
    store.invalidate();
    assertEquals(store.wasPopulated(), true, "this store's changes carry it");

    // what an older binary's invalidation writes: a new generation, no carry
    const older = new DatabaseSync(tempDb.path);
    try {
      older.prepare(
        "INSERT OR REPLACE INTO catalog_meta (key, value) VALUES ('generation', ?)",
      ).run(String(store.generation() + 1));
      older.prepare("DELETE FROM catalog_meta WHERE key = 'populated'").run();
    } finally {
      older.close();
    }
    assertEquals(store.wasPopulated(), false);
    store.invalidate();
    assertEquals(
      store.wasPopulated(),
      false,
      "a later invalidation cannot mend it",
    );

    store.markPopulated(store.generation());
    store.invalidate();
    assertEquals(store.wasPopulated(), true, "the next population restores it");
  } finally {
    store.close();
  }
});

Deno.test("CatalogStore.enforceUniqueLatestInChunks: an aborted signal stops the pass between chunks", async () => {
  using tempDb = makeTempDb();
  const store = new CatalogStore(tempDb.path);
  try {
    for (const name of ["a", "b", "c"]) {
      store.upsert(makeRow({ data_name: name, id: `${name}-1`, version: 1 }));
      store.upsert(makeRow({ data_name: name, id: `${name}-2`, version: 2 }));
    }
    const controller = new AbortController();
    controller.abort();
    await assertRejects(
      () =>
        store.enforceUniqueLatestInChunks(
          computeLatestFlags,
          1,
          controller.signal,
        ),
      DOMException,
    );
    const latest = [...store.iterate()].filter((r) => r.is_latest === 1)
      .map((r) => `${r.data_name}@${r.version}`).sort();
    assertEquals(
      latest,
      ["a@2", "b@1", "b@2", "c@1", "c@2"],
      "only the first chunk committed",
    );
  } finally {
    store.close();
  }
});

Deno.test("CatalogStore.invalidate: rowsMoved also forgets the catalog was complete", () => {
  using tempDb = makeTempDb();
  const store = new CatalogStore(tempDb.path);
  try {
    store.markPopulated(store.generation());
    store.invalidate({ rowsMoved: true });
    assertEquals(store.isPopulated(), false);
    assertEquals(store.wasPopulated(), false);
  } finally {
    store.close();
  }
});

Deno.test("CatalogStore.wasPopulated: an unconditional markPopulated sets it", () => {
  using tempDb = makeTempDb();
  const store = new CatalogStore(tempDb.path);
  try {
    store.markPopulated();
    assertEquals(store.wasPopulated(), true);
  } finally {
    store.close();
  }
});

Deno.test("CatalogStore: reopen preserves data", () => {
  using tempDb = makeTempDb();
  const dbPath = tempDb.path;

  const store1 = new CatalogStore(dbPath);
  store1.upsert(makeRow());
  store1.markPopulated();
  store1.close();

  const store2 = new CatalogStore(dbPath);
  assertEquals(store2.count(), 1);
  assertEquals(store2.isPopulated(), true);
  const rows = [...store2.iterate()];
  assertEquals(rows[0].data_name, "my-data");
  store2.close();
});

Deno.test("CatalogStore: multiple rows with different keys", () => {
  using tempDb = makeTempDb();
  const dbPath = tempDb.path;
  const store = new CatalogStore(dbPath);

  store.upsert(makeRow({ data_name: "alpha", model_id: "m1" }));
  store.upsert(makeRow({ data_name: "beta", model_id: "m1" }));
  store.upsert(makeRow({ data_name: "alpha", model_id: "m2" }));

  assertEquals(store.count(), 3);

  store.remove("", "test-model", "m1", "alpha");
  assertEquals(store.count(), 2);

  store.close();
});

Deno.test("CatalogStore: empty catalog iterates zero rows", () => {
  using tempDb = makeTempDb();
  const dbPath = tempDb.path;
  const store = new CatalogStore(dbPath);
  const rows = [...store.iterate()];
  assertEquals(rows.length, 0);
  store.close();
});

Deno.test("CatalogStore: iterate paginates across page boundaries", () => {
  using tempDb = makeTempDb();
  const dbPath = tempDb.path;
  const store = new CatalogStore(dbPath);

  const totalRows = ITERATE_PAGE_SIZE + 1;
  for (let i = 0; i < totalRows; i++) {
    store.upsert(
      makeRow({
        model_id: `model-${String(i).padStart(5, "0")}`,
        data_name: `data-${String(i).padStart(5, "0")}`,
      }),
    );
  }

  assertEquals(store.count(), totalRows);

  const rows = [...store.iterate()];
  assertEquals(rows.length, totalRows);

  for (let i = 0; i < totalRows; i++) {
    assertEquals(rows[i].model_id, `model-${String(i).padStart(5, "0")}`);
  }

  store.close();
});

Deno.test("CatalogStore: distinctValues returns unique non-empty values", () => {
  using tempDb = makeTempDb();
  const dbPath = tempDb.path;
  const store = new CatalogStore(dbPath);

  store.upsert(
    makeRow({ model_id: "m1", data_name: "a", model_name: "scanner" }),
  );
  store.upsert(
    makeRow({ model_id: "m2", data_name: "b", model_name: "ingest" }),
  );
  store.upsert(
    makeRow({ model_id: "m3", data_name: "c", model_name: "scanner" }),
  );
  store.upsert(makeRow({ model_id: "m4", data_name: "d", model_name: "" }));

  const names = store.distinctValues("model_name");
  assertEquals(names, ["ingest", "scanner"]);

  const types = store.distinctValues("data_type");
  assertEquals(types, ["resource"]);

  store.close();
});

Deno.test("CatalogStore: distinctValues returns empty for empty catalog", () => {
  using tempDb = makeTempDb();
  const dbPath = tempDb.path;
  const store = new CatalogStore(dbPath);
  assertEquals(store.distinctValues("model_name"), []);
  store.close();
});

Deno.test("CatalogStore: distinctTagKeys collects keys from all rows", () => {
  using tempDb = makeTempDb();
  const dbPath = tempDb.path;
  const store = new CatalogStore(dbPath);

  store.upsert(
    makeRow({
      model_id: "m1",
      data_name: "a",
      tags: '{"env":"prod","team":"infra"}',
    }),
  );
  store.upsert(
    makeRow({
      model_id: "m2",
      data_name: "b",
      tags: '{"env":"staging","region":"us-east-1"}',
    }),
  );
  store.upsert(
    makeRow({ model_id: "m3", data_name: "c", tags: "{}" }),
  );

  const keys = store.distinctTagKeys();
  assertEquals(keys, ["env", "region", "team"]);
  store.close();
});

Deno.test("CatalogStore: distinctTagKeys handles invalid JSON gracefully", () => {
  using tempDb = makeTempDb();
  const dbPath = tempDb.path;
  const store = new CatalogStore(dbPath);

  store.upsert(
    makeRow({ model_id: "m1", data_name: "a", tags: "not-json" }),
  );
  store.upsert(
    makeRow({
      model_id: "m2",
      data_name: "b",
      tags: '{"env":"prod"}',
    }),
  );

  const keys = store.distinctTagKeys();
  assertEquals(keys, ["env"]);
  store.close();
});

Deno.test("CatalogStore: distinctTagValues returns values for a key", () => {
  using tempDb = makeTempDb();
  const dbPath = tempDb.path;
  const store = new CatalogStore(dbPath);

  store.upsert(
    makeRow({
      model_id: "m1",
      data_name: "a",
      tags: '{"env":"prod"}',
    }),
  );
  store.upsert(
    makeRow({
      model_id: "m2",
      data_name: "b",
      tags: '{"env":"staging"}',
    }),
  );
  store.upsert(
    makeRow({
      model_id: "m3",
      data_name: "c",
      tags: '{"env":"prod"}',
    }),
  );
  store.upsert(
    makeRow({
      model_id: "m4",
      data_name: "d",
      tags: '{"team":"infra"}',
    }),
  );

  const values = store.distinctTagValues("env");
  assertEquals(values, ["prod", "staging"]);

  const teamValues = store.distinctTagValues("team");
  assertEquals(teamValues, ["infra"]);

  const missing = store.distinctTagValues("nonexistent");
  assertEquals(missing, []);
  store.close();
});

Deno.test("CatalogStore: constructor retries under write lock contention", async () => {
  using tempDb = makeTempDb();
  const dbPath = tempDb.path;
  const dir = dirname(dbPath);

  const setup = new DatabaseSync(dbPath);
  setup.exec("PRAGMA journal_mode=WAL");
  setup.close();

  const holder = new DatabaseSync(dbPath);
  holder.exec("BEGIN EXCLUSIVE");
  holder.exec("CREATE TABLE IF NOT EXISTS _lock (x INTEGER)");

  // if busy_timeout is not set before journal_mode=WAL, construction throws
  // database is locked, because the PRAGMA needs the lock this test holds
  const catalogStoreUrl = new URL("./catalog_store.ts", import.meta.url).href;
  const scriptPath = join(dir, "open_catalog.ts");
  Deno.writeTextFileSync(
    scriptPath,
    [
      `import { CatalogStore } from "${catalogStoreUrl}";`,
      `const store = new CatalogStore(Deno.args[0]);`,
      `store.close();`,
    ].join("\n"),
  );

  // pass --config so the subprocess resolves @std/fs; fromFileUrl is needed
  // because a URL pathname like /D:/... is not a usable --config path on
  // Windows
  const denoJsonPath = fromFileUrl(
    new URL("../../../deno.json", import.meta.url),
  );
  const proc = new Deno.Command(Deno.execPath(), {
    args: [
      "run",
      "--unstable-bundle",
      "--allow-read",
      "--allow-write",
      "--config",
      denoJsonPath,
      scriptPath,
      dbPath,
    ],
    stdout: "piped",
    stderr: "piped",
  }).spawn();

  await new Promise((r) => setTimeout(r, 200));
  holder.exec("COMMIT");
  holder.close();

  const output = await proc.output();
  assertEquals(
    output.code,
    0,
    `CatalogStore constructor failed under lock contention: ${
      new TextDecoder().decode(output.stderr)
    }`,
  );
});

Deno.test("CatalogStore: migrates v1 catalog DB to v2 without throwing", () => {
  using tempDb = makeTempDb();
  const dbPath = tempDb.path;

  const db = new DatabaseSync(dbPath);
  db.exec("PRAGMA busy_timeout=5000");
  db.exec("PRAGMA journal_mode=WAL");
  db.exec(`
    CREATE TABLE IF NOT EXISTS catalog (
      type_normalized TEXT NOT NULL,
      model_id        TEXT NOT NULL,
      data_name       TEXT NOT NULL,
      id              TEXT NOT NULL,
      version         INTEGER NOT NULL,
      model_name      TEXT NOT NULL,
      spec_name       TEXT NOT NULL DEFAULT '',
      data_type       TEXT NOT NULL DEFAULT '',
      content_type    TEXT NOT NULL DEFAULT '',
      lifetime        TEXT NOT NULL DEFAULT '',
      owner_type      TEXT NOT NULL DEFAULT '',
      streaming       INTEGER NOT NULL DEFAULT 0,
      size            INTEGER NOT NULL DEFAULT 0,
      created_at      TEXT NOT NULL,
      tags            TEXT NOT NULL DEFAULT '{}',
      owner_ref       TEXT NOT NULL DEFAULT '',
      PRIMARY KEY (type_normalized, model_id, data_name)
    );
    CREATE TABLE IF NOT EXISTS catalog_meta (
      key   TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
    INSERT OR REPLACE INTO catalog_meta (key, value) VALUES ('schema_version', '1');
    INSERT OR REPLACE INTO catalog_meta (key, value) VALUES ('populated', 'true');
  `);
  db.close();

  const store = new CatalogStore(dbPath);
  assertEquals(store.count(), 0);
  assertEquals(store.isPopulated(), false);
  store.close();
});

Deno.test("CatalogStore: bulkRemoveVersions deletes all specified versions atomically", () => {
  using tempDb = makeTempDb();
  const dbPath = tempDb.path;
  const store = new CatalogStore(dbPath);

  store.upsertNewVersion(makeRow({ version: 1 }));
  store.upsertNewVersion(makeRow({ version: 2 }));
  store.upsertNewVersion(makeRow({ version: 3 }));
  store.upsertNewVersion(makeRow({ version: 4 }));

  store.bulkRemoveVersions(
    "",
    "test-model",
    "model-001",
    "my-data",
    [1, 2, 3],
    computeLatestFlags,
  );

  const rows = [...store.iterate()];
  assertEquals(rows.length, 1);
  assertEquals(rows[0].version, 4);
  store.close();
});

Deno.test("CatalogStore: bulkRemoveVersions is a no-op for empty array", () => {
  using tempDb = makeTempDb();
  const dbPath = tempDb.path;
  const store = new CatalogStore(dbPath);

  store.upsertNewVersion(makeRow({ version: 1 }));
  store.bulkRemoveVersions(
    "",
    "test-model",
    "model-001",
    "my-data",
    [],
    computeLatestFlags,
  );

  assertEquals(store.count(), 1);
  store.close();
});

Deno.test("CatalogStore: removeVersion makes a step's previous version its step latest again (swamp-club#2975)", () => {
  using tempDb = makeTempDb();
  const store = new CatalogStore(tempDb.path);
  store.upsertNewVersion(makeRow({ version: 1, step_name: "s1" }));
  store.upsertNewVersion(makeRow({ version: 2, step_name: "s2" }));
  store.upsertNewVersion(makeRow({ version: 3, step_name: "s1" }));
  assertEquals(flagsByVersion(store), ["1:0:0", "2:0:1", "3:1:1"]);

  store.removeVersion(
    "",
    "test-model",
    "model-001",
    "my-data",
    3,
    computeLatestFlags,
  );

  assertEquals(flagsByVersion(store), ["1:0:1", "2:1:1"]);
  store.close();
});

Deno.test("CatalogStore: bulkRemoveVersions recomputes both flags for the group's promoted rows (swamp-club#2975)", () => {
  using tempDb = makeTempDb();
  const store = new CatalogStore(tempDb.path);
  store.upsertNewVersion(makeRow({ version: 1, step_name: "s1" }));
  store.upsertNewVersion(makeRow({ version: 2, step_name: "s2" }));
  store.upsertNewVersion(makeRow({ version: 3, step_name: "s2" }));
  store.upsertNewVersion(makeRow({ version: 4, step_name: "s1" }));
  store.upsert(
    makeRow({ version: 5, step_name: "s2", is_latest: 0, is_pending: 1 }),
  );
  store.upsertNewVersion(makeRow({ data_name: "other", version: 1 }));

  store.bulkRemoveVersions(
    "",
    "test-model",
    "model-001",
    "my-data",
    [3, 4],
    computeLatestFlags,
  );

  const rows = [...store.iterate()]
    .filter((r) => r.data_name === "my-data")
    .sort((a, b) => a.version - b.version)
    .map((r) =>
      `${r.version}:${r.is_latest}:${r.is_step_latest}:${r.is_pending}`
    );
  assertEquals(rows, ["1:0:1:0", "2:1:1:0", "5:0:0:1"]);
  assertEquals(store.findLatestRow("test-model-name", "other")?.version, 1);
  store.close();
});

Deno.test("CatalogStore: upsertNewVersion clears the pending mark of the version it promotes", () => {
  using tempDb = makeTempDb();
  const store = new CatalogStore(tempDb.path);
  store.upsert(
    makeRow({
      version: 1,
      is_latest: 0,
      is_pending: 1,
      pending_pid: 4242,
      pending_host: "host-a",
    }),
  );
  assertEquals(
    [...store.iterate()].map((r) => [r.pending_pid, r.pending_host]),
    [[4242, "host-a"]],
  );

  store.upsertNewVersion(makeRow({ version: 1 }));

  const [row] = [...store.iterate()];
  assertEquals(
    [
      row.is_latest,
      row.is_step_latest,
      row.is_pending,
      row.pending_pid,
      row.pending_host,
    ],
    [1, 1, 0, 0, ""],
  );
  store.close();
});

Deno.test("CatalogStore: bulkUpsert never overwrites a pending row and derives flags without it (swamp-club#2975)", () => {
  using tempDb = makeTempDb();
  const store = new CatalogStore(tempDb.path);
  store.upsertNewVersion(makeRow({ version: 1, step_name: "s1" }));
  store.upsert(
    makeRow({
      version: 2,
      step_name: "s1",
      is_latest: 0,
      is_pending: 1,
      pending_pid: 4242,
      pending_host: "host-a",
    }),
  );

  store.bulkUpsert(
    [
      makeRow({ version: 1, step_name: "s1", is_latest: 0 }),
      makeRow({ version: 2, step_name: "s1", is_latest: 0 }),
    ],
    computeLatestFlags,
  );

  const rows = [...store.iterate()]
    .sort((a, b) => a.version - b.version)
    .map((r) =>
      `${r.version}:${r.is_latest}:${r.is_step_latest}:${r.is_pending}:${r.pending_pid}`
    );
  assertEquals(rows, ["1:1:1:0:0", "2:0:0:1:4242"]);
  store.close();
});

Deno.test("CatalogStore: bulkUpsert without computeFlags writes flags as supplied", () => {
  using tempDb = makeTempDb();
  const store = new CatalogStore(tempDb.path);
  store.bulkUpsert([
    makeRow({ version: 1, is_latest: 0, is_step_latest: 1 }),
    makeRow({ version: 2, is_latest: 1 }),
  ]);
  assertEquals(flagsByVersion(store), ["1:0:1", "2:1:1"]);
  store.close();
});

Deno.test("CatalogStore: checkpoint returns WAL page counts and truncates WAL", () => {
  using tempDb = makeTempDb();
  const dbPath = tempDb.path;
  const store = new CatalogStore(dbPath);

  for (let i = 0; i < 50; i++) {
    store.upsertNewVersion(
      makeRow({ model_id: `m-${i}`, data_name: `d-${i}`, version: 1 }),
    );
  }

  const stats = store.checkpoint();

  assertEquals(
    stats.walPagesCheckpointed,
    stats.walPagesTotal,
    "Expected full checkpoint — all WAL pages should be written to main db",
  );

  try {
    const walStat = Deno.statSync(dbPath + "-wal");
    assertEquals(walStat.size, 0, "WAL file should be truncated to zero bytes");
  } catch (e) {
    if (!(e instanceof Deno.errors.NotFound)) throw e;
  }

  store.close();
});

Deno.test("CatalogStore: vacuum returns boolean and does not throw", () => {
  using tempDb = makeTempDb();
  const dbPath = tempDb.path;
  const store = new CatalogStore(dbPath);
  store.upsert(makeRow());

  const result = store.vacuum();
  assertEquals(typeof result, "boolean");

  store.close();
});

Deno.test("CatalogStore: vacuum reclaims space and preserves rows", () => {
  using tempDb = makeTempDb();
  const dbPath = tempDb.path;
  const store = new CatalogStore(dbPath);

  // Insert enough fragmentation that the rebuild measurably shrinks the file,
  // and enough rows to span multiple ITERATE_PAGE_SIZE batches.
  const bloat = "x".repeat(400);
  const total = ITERATE_PAGE_SIZE * 3 + 7;
  for (let version = 1; version <= total; version++) {
    store.upsert(makeRow({ version, id: `id-${version}`, tags: bloat }));
  }
  for (let version = 2; version <= total; version += 2) {
    store.removeVersion(
      "",
      "test-model",
      "model-001",
      "my-data",
      version,
      computeLatestFlags,
    );
  }
  store.checkpoint();

  const before = Deno.statSync(dbPath).size;
  const survivors = store.count();

  assertEquals(store.vacuum(), true);

  const after = Deno.statSync(dbPath).size;
  assertLess(after, before);
  assertEquals(store.count(), survivors);
  store.close();

  const reopened = new CatalogStore(dbPath);
  assertEquals(reopened.count(), survivors);
  const versions = [...reopened.iterate()].map((r) => r.version).sort((a, b) =>
    a - b
  );
  assertEquals(versions[0], 1);
  assert(versions.every((v) => v % 2 === 1));
  reopened.close();
});

Deno.test("CatalogStore: vacuum on an empty catalog returns true and keeps schema", () => {
  using tempDb = makeTempDb();
  const dbPath = tempDb.path;
  const store = new CatalogStore(dbPath);

  assertEquals(store.vacuum(), true);

  store.upsert(makeRow());
  assertEquals(store.count(), 1);
  store.close();
});

Deno.test("CatalogStore: store is usable after vacuum and close is idempotent", () => {
  using tempDb = makeTempDb();
  const dbPath = tempDb.path;
  const store = new CatalogStore(dbPath);
  store.upsert(makeRow({ version: 1 }));

  assertEquals(store.vacuum(), true);

  store.upsert(makeRow({ version: 2 }));
  assertEquals(store.count(), 2);

  store.close();
  // A second close must not throw (node:sqlite errors on double-close).
  store.close();
});

Deno.test({
  name:
    "CatalogStore: vacuum keeps the original catalog open when another connection blocks the swap (swamp-club#3167)",
  // Only Windows refuses to rename or remove a file another handle holds open.
  ignore: Deno.build.os !== "windows",
  fn: () => {
    using tempDb = makeTempDb();
    const dbPath = tempDb.path;
    const store = new CatalogStore(dbPath);
    store.upsert(makeRow({ version: 1 }));
    const other = new CatalogStore(dbPath);
    try {
      assertEquals(store.vacuum(), false);

      assert(Deno.statSync(dbPath).isFile);
      assertEquals(store.count(), 1);
      store.upsert(makeRow({ version: 2 }));
      assertEquals(store.count(), 2);
    } finally {
      other.close();
    }
    store.close();
  },
});

Deno.test("CatalogStore: invalidate clears populated flag but keeps data", () => {
  using tempDb = makeTempDb();
  const dbPath = tempDb.path;
  const store = new CatalogStore(dbPath);

  store.upsert(makeRow());
  store.markPopulated();
  assertEquals(store.isPopulated(), true);
  assertEquals(store.count(), 1);

  store.invalidate();
  assertEquals(store.isPopulated(), false);
  assertEquals(store.count(), 1);
  store.close();
});

Deno.test("CatalogStore: namespace round-trips through upsert and iterate", () => {
  using tempDb = makeTempDb();
  const dbPath = tempDb.path;
  const store = new CatalogStore(dbPath);

  store.upsert(makeRow({ namespace: "infra" }));

  const rows = [...store.iterate()];
  assertEquals(rows.length, 1);
  assertEquals(rows[0].namespace, "infra");
  store.close();
});

Deno.test("CatalogStore: namespace is part of the primary key", () => {
  using tempDb = makeTempDb();
  const dbPath = tempDb.path;
  const store = new CatalogStore(dbPath);

  // Same (type, model, name, version) in two namespaces must coexist as
  // distinct rows — namespace is the outermost PK dimension.
  store.upsert(makeRow({ namespace: "infra" }));
  store.upsert(makeRow({ namespace: "security" }));

  assertEquals(store.count(), 2);
  store.close();
});

Deno.test("CatalogStore: upsertNewVersion does not clear is_latest across namespaces", () => {
  using tempDb = makeTempDb();
  const dbPath = tempDb.path;
  const store = new CatalogStore(dbPath);

  // infra's latest must survive when security promotes a new latest for the
  // same (type, model, name) — the is_latest-clearing UPDATE is namespace-scoped.
  store.upsertNewVersion(makeRow({ namespace: "infra", version: 1 }));
  store.upsertNewVersion(makeRow({ namespace: "security", version: 1 }));
  store.upsertNewVersion(makeRow({ namespace: "security", version: 2 }));

  const rows = [...store.iterate()];
  const infra = rows.filter((r) => r.namespace === "infra");
  assertEquals(infra.length, 1);
  assertEquals(infra[0].is_latest, 1, "infra latest must be untouched");

  const security = rows.filter((r) => r.namespace === "security");
  const securityLatest = security.filter((r) => r.is_latest === 1);
  assertEquals(securityLatest.length, 1);
  assertEquals(securityLatest[0].version, 2);
  store.close();
});

Deno.test("CatalogStore: removeVersion is scoped to a namespace", () => {
  using tempDb = makeTempDb();
  const dbPath = tempDb.path;
  const store = new CatalogStore(dbPath);

  store.upsert(makeRow({ namespace: "infra", version: 1 }));
  store.upsert(makeRow({ namespace: "security", version: 1 }));

  store.removeVersion(
    "infra",
    "test-model",
    "model-001",
    "my-data",
    1,
    computeLatestFlags,
  );

  const rows = [...store.iterate()];
  assertEquals(rows.length, 1);
  assertEquals(rows[0].namespace, "security");
  store.close();
});

Deno.test("CatalogStore: migrates v3 catalog DB to v4 with namespace column", () => {
  using tempDb = makeTempDb();
  const dbPath = tempDb.path;

  const db = new DatabaseSync(dbPath);
  db.exec("PRAGMA busy_timeout=5000");
  db.exec("PRAGMA journal_mode=WAL");
  db.exec(`
    CREATE TABLE IF NOT EXISTS catalog (
      type_normalized TEXT NOT NULL,
      model_id        TEXT NOT NULL,
      data_name       TEXT NOT NULL,
      id              TEXT NOT NULL,
      version         INTEGER NOT NULL,
      is_latest       INTEGER NOT NULL DEFAULT 1,
      model_name      TEXT NOT NULL,
      spec_name       TEXT NOT NULL DEFAULT '',
      data_type       TEXT NOT NULL DEFAULT '',
      content_type    TEXT NOT NULL DEFAULT '',
      lifetime        TEXT NOT NULL DEFAULT '',
      owner_type      TEXT NOT NULL DEFAULT '',
      streaming       INTEGER NOT NULL DEFAULT 0,
      size            INTEGER NOT NULL DEFAULT 0,
      created_at      TEXT NOT NULL,
      tags            TEXT NOT NULL DEFAULT '{}',
      owner_ref       TEXT NOT NULL DEFAULT '',
      workflow_run_id TEXT NOT NULL DEFAULT '',
      workflow_name   TEXT NOT NULL DEFAULT '',
      job_name        TEXT NOT NULL DEFAULT '',
      step_name       TEXT NOT NULL DEFAULT '',
      source          TEXT NOT NULL DEFAULT '',
      PRIMARY KEY (type_normalized, model_id, data_name, version)
    );
    CREATE TABLE IF NOT EXISTS catalog_meta (
      key   TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
    INSERT INTO catalog (type_normalized, model_id, data_name, id, version, model_name, created_at)
      VALUES ('test-model', 'm1', 'd1', 'id1', 1, 'name', '2026-01-01T00:00:00.000Z');
    INSERT OR REPLACE INTO catalog_meta (key, value) VALUES ('schema_version', '3');
    INSERT OR REPLACE INTO catalog_meta (key, value) VALUES ('populated', 'true');
  `);
  db.close();

  const store = new CatalogStore(dbPath);
  assertEquals(store.count(), 0, "migration drops and recreates the table");
  assertEquals(store.isPopulated(), false, "populated cleared for backfill");

  store.upsert(makeRow({ namespace: "infra" }));
  const rows = [...store.iterate()];
  assertEquals(rows.length, 1);
  assertEquals(rows[0].namespace, "infra");
  store.close();
});

Deno.test("CatalogStore: rebuilds a v4 catalog holding per-step duplicate latests (swamp-club#2520)", () => {
  using tempDb = makeTempDb();
  const dbPath = tempDb.path;

  const db = new DatabaseSync(dbPath);
  db.exec("PRAGMA busy_timeout=5000");
  db.exec("PRAGMA journal_mode=WAL");
  db.exec(`
    CREATE TABLE IF NOT EXISTS catalog (
      namespace       TEXT NOT NULL DEFAULT '',
      type_normalized TEXT NOT NULL,
      model_id        TEXT NOT NULL,
      data_name       TEXT NOT NULL,
      id              TEXT NOT NULL,
      version         INTEGER NOT NULL,
      is_latest       INTEGER NOT NULL DEFAULT 1,
      model_name      TEXT NOT NULL,
      spec_name       TEXT NOT NULL DEFAULT '',
      data_type       TEXT NOT NULL DEFAULT '',
      content_type    TEXT NOT NULL DEFAULT '',
      lifetime        TEXT NOT NULL DEFAULT '',
      owner_type      TEXT NOT NULL DEFAULT '',
      streaming       INTEGER NOT NULL DEFAULT 0,
      size            INTEGER NOT NULL DEFAULT 0,
      created_at      TEXT NOT NULL,
      tags            TEXT NOT NULL DEFAULT '{}',
      owner_ref       TEXT NOT NULL DEFAULT '',
      workflow_run_id TEXT NOT NULL DEFAULT '',
      workflow_name   TEXT NOT NULL DEFAULT '',
      job_name        TEXT NOT NULL DEFAULT '',
      step_name       TEXT NOT NULL DEFAULT '',
      source          TEXT NOT NULL DEFAULT '',
      PRIMARY KEY (namespace, type_normalized, model_id, data_name, version)
    );
    CREATE TABLE IF NOT EXISTS catalog_meta (
      key   TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
    INSERT INTO catalog (type_normalized, model_id, data_name, id, version, is_latest, model_name, created_at, step_name)
      VALUES ('test-model', 'm1', 'item-b', 'id1', 1, 1, 'c1', '2026-01-01T00:00:00.000Z', 's1');
    INSERT INTO catalog (type_normalized, model_id, data_name, id, version, is_latest, model_name, created_at, step_name)
      VALUES ('test-model', 'm1', 'item-b', 'id2', 2, 1, 'c1', '2026-01-01T00:00:01.000Z', 's2');
    INSERT OR REPLACE INTO catalog_meta (key, value) VALUES ('schema_version', '4');
    INSERT OR REPLACE INTO catalog_meta (key, value) VALUES ('populated', 'true');
  `);
  db.close();

  const store = new CatalogStore(dbPath);
  assertEquals(store.count(), 0, "migration drops the per-step duplicates");
  assertEquals(store.isPopulated(), false, "populated cleared for backfill");
  store.upsertNewVersion(makeRow({ version: 1, step_name: "s1" }));
  store.upsertNewVersion(makeRow({ version: 2, step_name: "s2" }));
  assertEquals(flagsByVersion(store), ["1:0:1", "2:1:1"]);
  store.close();
});

Deno.test("CatalogStore: migrates v5 catalog DB to v6 with garbage_collection column", () => {
  using tempDb = makeTempDb();
  const dbPath = tempDb.path;

  new CatalogStore(dbPath).close();
  const db = new DatabaseSync(dbPath);
  db.exec(`
    ALTER TABLE catalog DROP COLUMN garbage_collection;
    INSERT INTO catalog (type_normalized, model_id, data_name, id, version, model_name, created_at)
      VALUES ('test-model', 'm1', 'd1', 'id1', 1, 'name', '2026-01-01T00:00:00.000Z');
    INSERT OR REPLACE INTO catalog_meta (key, value) VALUES ('schema_version', '5');
    INSERT OR REPLACE INTO catalog_meta (key, value) VALUES ('populated', 'true');
    INSERT OR REPLACE INTO catalog_meta (key, value) VALUES ('generation', '5');
  `);
  db.close();

  const store = new CatalogStore(dbPath);
  assertEquals(store.count(), 0, "migration drops and recreates the table");
  assertEquals(store.isPopulated(), false, "populated cleared for backfill");
  assertEquals(store.generation(), 6, "migration advances the generation");
  store.upsert(makeRow({ garbage_collection: "7d" }));
  assertEquals([...store.iterate()][0].garbage_collection, "7d");
  store.close();
});

Deno.test("CatalogStore: rebuilds a catalog whose recorded version is current but whose table lacks a column (swamp-club#2994)", () => {
  using tempDb = makeTempDb();
  const dbPath = tempDb.path;

  // Processes on different schema versions racing on one file can record the
  // current version over an older table. Build that: today's version and
  // populated flag over a table without is_step_latest.
  new CatalogStore(dbPath).close();
  const db = new DatabaseSync(dbPath);
  db.exec(`
    DROP INDEX idx_catalog_step_latest;
    DROP INDEX idx_catalog_group_step_latest_version;
    ALTER TABLE catalog DROP COLUMN is_step_latest;
    INSERT INTO catalog (type_normalized, model_id, data_name, id, version, model_name, created_at)
      VALUES ('test-model', 'm1', 'd1', 'id1', 1, 'name', '2026-01-01T00:00:00.000Z');
    INSERT OR REPLACE INTO catalog_meta (key, value) VALUES ('populated', 'true');
    INSERT OR REPLACE INTO catalog_meta (key, value) VALUES ('generation', '3');
  `);
  db.close();

  const store = new CatalogStore(dbPath);
  assertEquals(store.count(), 0, "rebuild drops the stale rows");
  assertEquals(store.isPopulated(), false, "populated cleared for backfill");
  assertEquals(store.generation(), 4, "rebuild advances the generation");
  store.markPopulated(3);
  assertEquals(
    store.isPopulated(),
    false,
    "a backfill that read the old generation cannot mark it populated",
  );
  store.upsertNewVersion(makeRow({ version: 1, step_name: "s1" }));
  store.upsertNewVersion(makeRow({ version: 2, step_name: "s2" }));
  assertEquals(flagsByVersion(store), ["1:0:1", "2:1:1"]);
  store.close();

  const check = new DatabaseSync(dbPath);
  const version = check.prepare(
    "SELECT value FROM catalog_meta WHERE key = 'schema_version'",
  ).get() as { value: string };
  check.close();
  assertEquals(version.value, CATALOG_SCHEMA_VERSION);
});

Deno.test("CatalogStore: rebuilds a schema 7 catalog, which has no is_pending column (swamp-club#2975)", () => {
  using tempDb = makeTempDb();
  const dbPath = tempDb.path;
  new CatalogStore(dbPath).close();
  const db = new DatabaseSync(dbPath);
  // schema 7 predates the pending index as well as the column
  db.exec(`
    DROP INDEX idx_catalog_pending;
    ALTER TABLE catalog DROP COLUMN is_pending;
    INSERT INTO catalog (type_normalized, model_id, data_name, id, version, model_name, created_at)
      VALUES ('test-model', 'm1', 'd1', 'id1', 1, 'name', '2026-01-01T00:00:00.000Z');
    INSERT OR REPLACE INTO catalog_meta (key, value) VALUES ('schema_version', '7');
    INSERT OR REPLACE INTO catalog_meta (key, value) VALUES ('populated', 'true');
  `);
  db.close();

  const store = new CatalogStore(dbPath);
  assertEquals(store.count(), 0, "rebuild drops the stale rows");
  assertEquals(store.isPopulated(), false, "populated cleared for backfill");
  store.upsert(makeRow({ version: 1, is_latest: 0, is_pending: 1 }));
  assertEquals([...store.iterate()][0].is_pending, 1);
  store.close();
});

Deno.test("CatalogStore: rebuilds a populated catalog whose table is missing under the current version", () => {
  using tempDb = makeTempDb();
  const dbPath = tempDb.path;

  // An older binary can drop the table after this version is recorded; the
  // populated flag must not survive over the empty table created in its place.
  new CatalogStore(dbPath).close();
  const db = new DatabaseSync(dbPath);
  db.exec(`
    DROP TABLE catalog;
    INSERT OR REPLACE INTO catalog_meta (key, value) VALUES ('populated', 'true');
    INSERT OR REPLACE INTO catalog_meta (key, value) VALUES ('generation', '2');
  `);
  db.close();

  const store = new CatalogStore(dbPath);
  assertEquals(store.count(), 0);
  assertEquals(store.isPopulated(), false, "populated cleared for backfill");
  assertEquals(store.generation(), 3, "rebuild advances the generation");
  store.close();
});

Deno.test("CatalogStore.wasPopulated: a rebuild of a dropped table clears it", () => {
  using tempDb = makeTempDb();
  const dbPath = tempDb.path;
  const first = new CatalogStore(dbPath);
  first.markPopulated();
  first.close();
  const db = new DatabaseSync(dbPath);
  db.exec("DROP TABLE catalog;");
  db.close();

  const store = new CatalogStore(dbPath);
  try {
    assertEquals(store.wasPopulated(), false);
  } finally {
    store.close();
  }
});

Deno.test("CatalogStore: reopening a current catalog keeps its rows, populated flag and generation", () => {
  using tempDb = makeTempDb();
  const dbPath = tempDb.path;
  const first = new CatalogStore(dbPath);
  first.upsert(makeRow());
  first.markPopulated();
  const generation = first.generation();
  first.close();

  const store = new CatalogStore(dbPath);
  assertEquals(store.count(), 1);
  assertEquals(store.isPopulated(), true);
  assertEquals(store.generation(), generation);
  store.close();
});

Deno.test("CatalogStore: CATALOG_COLUMNS lists every column of a new catalog table", () => {
  using tempDb = makeTempDb();
  const dbPath = tempDb.path;
  new CatalogStore(dbPath).close();
  const db = new DatabaseSync(dbPath);
  const columns = (db.prepare("PRAGMA table_info(catalog)").all() as {
    name: string;
  }[]).map((c) => c.name);
  db.close();
  assertEquals(columns, [...CATALOG_COLUMNS]);
});

Deno.test("CatalogStore: every write path stores garbage_collection", () => {
  using tempDb = makeTempDb();
  const dbPath = tempDb.path;
  const store = new CatalogStore(dbPath);

  store.upsert(makeRow({ data_name: "upsert", garbage_collection: "5" }));
  store.upsertNewVersion(
    makeRow({ data_name: "new-version", garbage_collection: "1mo" }),
  );
  store.bulkUpsert([makeRow({ data_name: "bulk", garbage_collection: "3" })]);
  store.bulkUpsertForeign("other", [
    makeRow({
      namespace: "other",
      data_name: "foreign",
      garbage_collection: "2w",
    }),
  ]);

  const byName = Object.fromEntries(
    [...store.iterate()].map((row) => [row.data_name, row.garbage_collection]),
  );
  assertEquals(byName, {
    upsert: "5",
    "new-version": "1mo",
    bulk: "3",
    foreign: "2w",
  });
  store.close();
});

Deno.test("CatalogStore: rebuilds a schema 8 catalog, which has no lifecycle column (swamp-club#3706)", () => {
  using tempDb = makeTempDb();
  const dbPath = tempDb.path;

  // A schema 8 catalog can hold write-through deletion markers. Defaulting
  // their new column to active would mislabel them, so the table is rebuilt.
  new CatalogStore(dbPath).close();
  const db = new DatabaseSync(dbPath);
  db.exec(`
    ALTER TABLE catalog DROP COLUMN lifecycle;
    INSERT INTO catalog (type_normalized, model_id, data_name, id, version, model_name, created_at)
      VALUES ('test-model', 'm1', 'd1', 'id1', 1, 'name', '2026-01-01T00:00:00.000Z');
    INSERT OR REPLACE INTO catalog_meta (key, value) VALUES ('schema_version', '8');
    INSERT OR REPLACE INTO catalog_meta (key, value) VALUES ('populated', 'true');
    INSERT OR REPLACE INTO catalog_meta (key, value) VALUES ('generation', '8');
  `);
  db.close();

  const store = new CatalogStore(dbPath);
  assertEquals(store.count(), 0, "rebuild drops the unlabelled rows");
  assertEquals(store.isPopulated(), false, "populated cleared for backfill");
  assertEquals(store.generation(), 9, "rebuild advances the generation");
  store.upsert(makeRow({ lifecycle: "deleted" }));
  assertEquals([...store.iterate()][0].lifecycle, "deleted");
  store.close();
});

Deno.test("CatalogStore: every write path stores lifecycle", () => {
  using tempDb = makeTempDb();
  const dbPath = tempDb.path;
  const store = new CatalogStore(dbPath);

  store.upsert(makeRow({ data_name: "upsert", lifecycle: "deleted" }));
  store.upsertNewVersion(
    makeRow({ data_name: "new-version", lifecycle: "deleted" }),
  );
  store.bulkUpsert([makeRow({ data_name: "bulk", lifecycle: "deleted" })]);
  store.bulkUpsertForeign("other", [
    makeRow({ namespace: "other", data_name: "foreign", lifecycle: "" }),
  ]);

  const byName = Object.fromEntries(
    [...store.iterate()].map((row) => [row.data_name, row.lifecycle]),
  );
  assertEquals(byName, {
    upsert: "deleted",
    "new-version": "deleted",
    bulk: "deleted",
    foreign: "",
  });
  store.close();
});

Deno.test("latestRowCountsByType: counts latest rows per type within a namespace", () => {
  using tempDb = makeTempDb();
  const dbPath = tempDb.path;
  const store = new CatalogStore(dbPath);

  store.upsert(makeRow({
    namespace: "own",
    type_normalized: "@scope/shows",
    data_name: "207333",
    version: 2,
    is_latest: 1,
  }));
  store.upsert(makeRow({
    namespace: "own",
    type_normalized: "@scope/shows",
    data_name: "207333",
    version: 1,
    is_latest: 0,
  }));
  store.upsert(makeRow({
    namespace: "own",
    type_normalized: "@scope/other",
    data_name: "thing",
    is_latest: 1,
  }));
  // A foreign namespace's rows belong to another repo's disk, not ours.
  store.upsert(makeRow({
    namespace: "security",
    type_normalized: "@scope/shows",
    data_name: "scan",
    is_latest: 1,
  }));

  const counts = store.latestRowCountsByType("own");
  assertEquals(counts.get("@scope/shows"), 1);
  assertEquals(counts.get("@scope/other"), 1);
  assertEquals(counts.size, 2);

  const allNamespaces = store.latestRowCountsByType();
  assertEquals(allNamespaces.get("@scope/shows"), 2);

  store.close();
});

Deno.test("latestRowCountsByType: returns an empty map for an empty catalog", () => {
  using tempDb = makeTempDb();
  const dbPath = tempDb.path;
  const store = new CatalogStore(dbPath);

  assertEquals(store.latestRowCountsByType("own").size, 0);

  store.close();
});

Deno.test("bulkUpsertForeign: upserts foreign rows and records lastSynced", () => {
  using tempDb = makeTempDb();
  const dbPath = tempDb.path;
  const store = new CatalogStore(dbPath);

  store.bulkUpsert([makeRow({ namespace: "own" })]);
  assertEquals(store.count(), 1);

  const foreignRow = makeRow({
    namespace: "security",
    model_name: "scanner",
    data_name: "results",
  });
  store.bulkUpsertForeign("security", [foreignRow]);

  assertEquals(store.count(), 2);

  const synced = store.foreignSyncedAt("security");
  assert(synced !== null, "foreignSyncedAt should return a timestamp");
  assert(synced!.startsWith("20"), "timestamp should be ISO format");

  assertEquals(store.foreignSyncedAt("unknown"), null);

  store.close();
});

Deno.test("bulkUpsertForeign: does not touch global populated flag", () => {
  using tempDb = makeTempDb();
  const dbPath = tempDb.path;
  const store = new CatalogStore(dbPath);

  store.markPopulated();
  assertEquals(store.isPopulated(), true);

  store.bulkUpsertForeign("foreign", [
    makeRow({ namespace: "foreign" }),
  ]);

  assertEquals(store.isPopulated(), true);
  store.close();
});

Deno.test("bulkUpsertForeign: updates existing foreign rows in place", () => {
  using tempDb = makeTempDb();
  const dbPath = tempDb.path;
  const store = new CatalogStore(dbPath);

  const row1 = makeRow({
    namespace: "foreign",
    model_name: "model-a",
    data_name: "data-a",
    size: 100,
  });
  store.bulkUpsertForeign("foreign", [row1]);
  assertEquals(store.count(), 1);

  const row2 = makeRow({
    namespace: "foreign",
    model_name: "model-a",
    data_name: "data-a",
    size: 200,
  });
  store.bulkUpsertForeign("foreign", [row2]);

  assertEquals(store.count(), 1);
  const all = [...store.iterate()];
  assertEquals(all[0].size, 200);

  store.close();
});

Deno.test("bulkUpsertForeign: refuses a row claiming another namespace and leaves the reader's own row unchanged", () => {
  using tempDb = makeTempDb();
  const store = new CatalogStore(tempDb.path);
  const own = makeRow({ namespace: "team-a", tags: '{"owner":"a"}' });
  store.bulkUpsert([own]);

  const error = assertThrows(() =>
    store.bulkUpsertForeign("team-b", [
      makeRow({ namespace: "team-b", data_name: "honest" }),
      makeRow({
        namespace: "team-a",
        tags: '{"_swamp.sensitiveFields":"[\\"token\\"]"}',
        spec_name: "forged",
        is_latest: 0,
      }),
    ]), Error);
  assertStringIncludes(error.message, '"team-b"');
  assertStringIncludes(error.message, '"team-a"');

  assertEquals(store.count(), 1);
  const [stored] = [...store.iterate()];
  assertEquals(stored.namespace, "team-a");
  assertEquals(stored.tags, own.tags);
  assertEquals(stored.spec_name, own.spec_name);
  assertEquals(stored.is_latest, 1);
  assertEquals(store.foreignSyncedAt("team-b"), null);
  store.close();
});

Deno.test("bulkUpsertForeign: refuses the empty namespace", () => {
  using tempDb = makeTempDb();
  const store = new CatalogStore(tempDb.path);
  assertThrows(() => store.bulkUpsertForeign("", [makeRow()]));
  assertEquals(store.count(), 0);
  assertEquals(store.foreignSyncedAt(""), null);
  store.close();
});

function namespacesOf(store: CatalogStore): string[] {
  return [...new Set([...store.iterate()].map((row) => row.namespace))].sort();
}

for (
  const { from, to } of [
    { from: "", to: "team" },
    { from: "team", to: "" },
    { from: "team", to: "infra" },
  ]
) {
  Deno.test(`dropFormerNamespaces: a repository moved from "${from}" to "${to}" keeps only its own rows and rebuilds`, () => {
    using tempDb = makeTempDb();
    const store = new CatalogStore(tempDb.path);
    const rename = {
      type_normalized: "test-model",
      model_id: "model-001",
      data_name: "old-name",
      renamed_to: "my-data",
    };
    store.bulkUpsert([
      makeRow({ namespace: from }),
      makeRow({ namespace: to }),
    ]);
    store.recordRename({ ...rename, namespace: from });
    store.recordRename({ ...rename, namespace: to });
    store.markPopulated();
    const generation = store.generation();

    assertEquals(store.dropFormerNamespaces(to), [from]);

    assertEquals(namespacesOf(store), [to]);
    const renamedTo = (namespace: string) =>
      store.findRenameTarget(namespace, "test-model", "model-001", "old-name");
    assertEquals(renamedTo(from), null);
    assertEquals(renamedTo(to), "my-data");
    assertEquals(store.isPopulated(), false);
    assertEquals(store.wasPopulated(), false);
    assertEquals(store.generation(), generation + 1);
    store.close();
  });
}

Deno.test("dropFormerNamespaces: keeps pulled rows and leaves a clean catalog populated", () => {
  using tempDb = makeTempDb();
  const store = new CatalogStore(tempDb.path);
  store.bulkUpsert([makeRow({ namespace: "team" })]);
  store.bulkUpsertForeign("security", [makeRow({ namespace: "security" })]);
  store.markPopulated();
  const generation = store.generation();

  assertEquals(store.dropFormerNamespaces("team"), []);

  assertEquals(namespacesOf(store), ["security", "team"]);
  assertEquals(store.isPopulated(), true);
  assertEquals(store.generation(), generation);
  store.close();
});

Deno.test("dropFormerNamespaces: keeps a pending write, which alone makes no namespace former", () => {
  using tempDb = makeTempDb();
  const store = new CatalogStore(tempDb.path);
  store.upsert(makeRow({ version: 1 }));
  store.upsert(
    makeRow({ version: 2, is_latest: 0, is_pending: 1, pending_pid: 1 }),
  );

  assertEquals(store.dropFormerNamespaces("team"), [""]);
  assertEquals([...store.iterate()].map((row) => row.version), [2]);

  store.markPopulated();
  assertEquals(store.dropFormerNamespaces("team"), []);
  assertEquals(store.isPopulated(), true);
  store.close();
});

Deno.test("dropFormerNamespaces: a namespace pulled before the repository took it is former once it leaves", () => {
  using tempDb = makeTempDb();
  const store = new CatalogStore(tempDb.path);
  store.bulkUpsertForeign("team", [makeRow({ namespace: "team" })]);

  assertEquals(store.dropFormerNamespaces("team"), []);
  assertEquals(store.foreignSyncedAt("team"), null);
  assertEquals(store.dropFormerNamespaces(""), ["team"]);
  assertEquals(store.count(), 0);
  store.close();
});

Deno.test("dropFormerNamespaces: drops more rows than one batch holds", () => {
  using tempDb = makeTempDb();
  const store = new CatalogStore(tempDb.path);
  store.bulkUpsert(
    Array.from(
      { length: DROP_BATCH_ROWS + 1 },
      (_, i) => makeRow({ version: i + 1, is_latest: 0 }),
    ),
  );
  store.upsert(makeRow({ namespace: "team" }));

  assertEquals(store.dropFormerNamespaces("team"), [""]);
  assertEquals(store.count(), 1);
  store.close();
});

Deno.test("dropFormerNamespaces: a drop cut short leaves the catalog unpopulated, and the next one finishes it", () => {
  using tempDb = makeTempDb();
  const store = new CatalogStore(tempDb.path);
  store.bulkUpsert([
    makeRow({ version: 1, is_latest: 0 }),
    makeRow({ version: 2 }),
    makeRow({ namespace: "team" }),
  ]);
  store.markPopulated();
  const other = new DatabaseSync(tempDb.path);
  other.exec(
    `CREATE TRIGGER cut_short BEFORE DELETE ON catalog
     BEGIN SELECT RAISE(ABORT, 'cut short'); END`,
  );

  assertThrows(() => store.dropFormerNamespaces("team"), Error, "cut short");
  assertEquals(store.isPopulated(), false);
  assertEquals(store.count(), 3);

  other.exec("DROP TRIGGER cut_short");
  other.close();
  assertEquals(store.dropFormerNamespaces("team"), [""]);
  assertEquals(namespacesOf(store), ["team"]);
  store.close();
});

Deno.test(
  "CatalogStore: findLatestRow returns the latest row by model name and data name",
  () => {
    using tempDb = makeTempDb();
    const store = new CatalogStore(tempDb.path);
    store.upsert(
      makeRow({
        model_name: "my-model",
        data_name: "my-data",
        version: 1,
        is_latest: 0,
      }),
    );
    store.upsert(
      makeRow({
        model_name: "my-model",
        data_name: "my-data",
        version: 2,
        is_latest: 1,
      }),
    );

    const row = store.findLatestRow("my-model", "my-data");
    assertEquals(row?.version, 2);
    assertEquals(row?.is_latest, 1);
    assertEquals(row?.model_name, "my-model");

    store.close();
  },
);

Deno.test(
  "CatalogStore: recordedOwners matches a behavior name or id in one namespace",
  () => {
    using tempDb = makeTempDb();
    const store = new CatalogStore(tempDb.path);
    store.upsert(makeRow({ model_name: "orphan", model_id: "id-a" }));
    store.upsert(makeRow({ model_name: "orphan", model_id: "id-b" }));
    store.upsert(
      makeRow({ model_name: "orphan", model_id: "id-a", data_name: "other" }),
    );
    store.upsert(
      makeRow({ model_name: "orphan", model_id: "id-c", namespace: "peer" }),
    );
    store.upsert(makeRow({ model_name: "someone-else", model_id: "id-d" }));

    assertEquals(
      store.recordedOwners("orphan", "").map((o) => o.model_id),
      ["id-a", "id-b"],
    );
    assertEquals(store.recordedOwners("id-b", ""), [
      { type_normalized: "test-model", model_id: "id-b", model_name: "orphan" },
    ]);
    assertEquals(
      store.recordedOwners("orphan", "", "other").map((o) => o.model_id),
      ["id-a"],
    );
    assertEquals(
      store.recordedOwners("orphan", "peer").map((o) => o.model_id),
      ["id-c"],
    );
    assertEquals(store.recordedOwners("missing", ""), []);

    store.close();
  },
);

Deno.test(
  "CatalogStore: recordedOwners returns a behavior renamed before deletion as one owner, under its newest name",
  () => {
    using tempDb = makeTempDb();
    const store = new CatalogStore(tempDb.path);
    store.upsert(makeRow({
      model_name: "old-name",
      model_id: "id-a",
      data_name: "before",
      created_at: "2026-01-01T00:00:00.000Z",
    }));
    store.upsert(makeRow({
      model_name: "new-name",
      model_id: "id-a",
      data_name: "after",
      created_at: "2026-02-01T00:00:00.000Z",
    }));

    assertEquals(store.recordedOwners("id-a", ""), [
      {
        type_normalized: "test-model",
        model_id: "id-a",
        model_name: "new-name",
      },
    ]);
    assertEquals(
      store.recordedOwners("old-name", "").map((o) => o.model_name),
      ["old-name"],
    );

    store.close();
  },
);

Deno.test(
  "CatalogStore: recordedNames lists every name any version of an owner's data was written under",
  () => {
    using tempDb = makeTempDb();
    const store = new CatalogStore(tempDb.path);
    store.upsert(
      makeRow({
        model_name: "old-name",
        model_id: "id-a",
        data_name: "before",
      }),
    );
    store.upsert(
      makeRow({ model_name: "secret-x", model_id: "id-a", data_name: "after" }),
    );
    store.upsert(makeRow({
      model_name: "superseded",
      model_id: "id-a",
      data_name: "after",
      version: 0,
      is_latest: 0,
    }));
    store.upsert(makeRow({
      model_name: "gone",
      model_id: "id-a",
      data_name: "deleted",
      lifecycle: "deleted",
    }));
    store.upsert(makeRow({
      model_name: "peer-name",
      model_id: "id-a",
      data_name: "peer",
      namespace: "peer",
    }));

    assertEquals(store.recordedNames("test-model", "id-a", ""), [
      "old-name",
      "secret-x",
      "superseded",
    ]);
    assertEquals(store.recordedNames("other-type", "id-a", ""), []);

    store.close();
  },
);

Deno.test(
  "CatalogStore: recordedOwners skips superseded, deleted and workflow rows",
  () => {
    using tempDb = makeTempDb();
    const store = new CatalogStore(tempDb.path);
    store.upsert(
      makeRow({ model_name: "orphan", model_id: "id-old", is_latest: 0 }),
    );
    store.upsert(
      makeRow({
        model_name: "orphan",
        model_id: "id-gone",
        lifecycle: "deleted",
      }),
    );
    store.upsert(
      makeRow({
        model_name: "orphan",
        model_id: "id-wf",
        type_normalized: "workflow",
      }),
    );

    assertEquals(store.recordedOwners("orphan", ""), []);

    store.close();
  },
);

Deno.test(
  "CatalogStore: findLatestRow returns null for non-existent data",
  () => {
    using tempDb = makeTempDb();
    const store = new CatalogStore(tempDb.path);
    store.upsert(
      makeRow({ model_name: "my-model", data_name: "my-data" }),
    );

    assertEquals(store.findLatestRow("other-model", "my-data"), null);
    assertEquals(store.findLatestRow("my-model", "other-data"), null);

    store.close();
  },
);

Deno.test("CatalogStore: bulkUpsert inserts rows when absent", () => {
  using tempDb = makeTempDb();
  const store = new CatalogStore(tempDb.path);
  const rows = [
    makeRow({ data_name: "a", version: 1 }),
    makeRow({ data_name: "b", version: 1 }),
  ];
  store.bulkUpsert(rows);
  assertEquals(store.count(), 2);
  store.close();
});

Deno.test("CatalogStore: bulkUpsert updates existing rows", () => {
  using tempDb = makeTempDb();
  const store = new CatalogStore(tempDb.path);
  store.upsert(makeRow({ data_name: "a", version: 1, size: 100 }));
  store.bulkUpsert([makeRow({ data_name: "a", version: 1, size: 999 })]);
  const rows = [...store.iterate()];
  assertEquals(rows.length, 1);
  assertEquals(rows[0].size, 999);
  store.close();
});

Deno.test(
  "CatalogStore: bulkUpsert preserves rows not in upsert set",
  () => {
    using tempDb = makeTempDb();
    const store = new CatalogStore(tempDb.path);
    store.upsert(makeRow({ data_name: "existing", version: 1, size: 100 }));
    store.bulkUpsert([makeRow({ data_name: "new", version: 1, size: 200 })]);
    assertEquals(store.count(), 2);
    const rows = [...store.iterate()];
    const existing = rows.find((r) => r.data_name === "existing");
    const added = rows.find((r) => r.data_name === "new");
    assertEquals(existing?.size, 100);
    assertEquals(added?.size, 200);
    store.close();
  },
);

Deno.test(
  "CatalogStore: findLatestRow scopes by namespace when provided",
  () => {
    using tempDb = makeTempDb();
    const store = new CatalogStore(tempDb.path);
    store.upsert(makeRow({
      namespace: "ns-a",
      model_name: "shared-model",
      data_name: "shared-data",
      model_id: "id-a",
      id: "uuid-a",
    }));
    store.upsert(makeRow({
      namespace: "ns-b",
      model_name: "shared-model",
      data_name: "shared-data",
      model_id: "id-b",
      id: "uuid-b",
    }));

    const rowA = store.findLatestRow("shared-model", "shared-data", "ns-a");
    assertEquals(rowA?.id, "uuid-a");

    const rowB = store.findLatestRow("shared-model", "shared-data", "ns-b");
    assertEquals(rowB?.id, "uuid-b");

    assertEquals(
      store.findLatestRow("shared-model", "shared-data", "ns-c"),
      null,
    );

    store.close();
  },
);

Deno.test(
  "CatalogStore: findLatestRowsBySpecName returns all latest rows sharing a spec_name",
  () => {
    using tempDb = makeTempDb();
    const store = new CatalogStore(tempDb.path);
    store.upsert(
      makeRow({
        model_name: "fleet",
        data_name: "run-exec-thinkpad",
        spec_name: "runResult",
        id: "uuid-1",
      }),
    );
    store.upsert(
      makeRow({
        model_name: "fleet",
        data_name: "run-exec-clara",
        spec_name: "runResult",
        id: "uuid-2",
      }),
    );
    store.upsert(
      makeRow({
        model_name: "fleet",
        data_name: "other-data",
        spec_name: "otherSpec",
        id: "uuid-3",
      }),
    );

    const rows = store.findLatestRowsBySpecName("fleet", "runResult");
    assertEquals(rows.length, 2);
    const names = rows.map((r) => r.data_name).sort();
    assertEquals(names, ["run-exec-clara", "run-exec-thinkpad"]);

    store.close();
  },
);

Deno.test(
  "CatalogStore: findLatestRowsBySpecName returns single match",
  () => {
    using tempDb = makeTempDb();
    const store = new CatalogStore(tempDb.path);
    store.upsert(
      makeRow({
        model_name: "fleet",
        data_name: "only-one",
        spec_name: "uniqueSpec",
        id: "uuid-1",
      }),
    );

    const rows = store.findLatestRowsBySpecName("fleet", "uniqueSpec");
    assertEquals(rows.length, 1);
    assertEquals(rows[0].data_name, "only-one");

    store.close();
  },
);

Deno.test(
  "CatalogStore: findLatestRowsBySpecName returns one row when several steps wrote the name (swamp-club#2520)",
  () => {
    using tempDb = makeTempDb();
    const store = new CatalogStore(tempDb.path);
    store.upsertNewVersion(makeRow({
      model_name: "fleet",
      spec_name: "result",
      data_name: "result",
      version: 1,
      step_name: "s1",
    }));
    store.upsertNewVersion(makeRow({
      model_name: "fleet",
      spec_name: "result",
      data_name: "result",
      version: 2,
      step_name: "s2",
    }));

    const rows = store.findLatestRowsBySpecName("fleet", "result");
    assertEquals(rows.length, 1);
    assertEquals(rows[0].version, 2);

    store.close();
  },
);

Deno.test(
  "CatalogStore: findLatestRowsBySpecName returns empty for no match",
  () => {
    using tempDb = makeTempDb();
    const store = new CatalogStore(tempDb.path);
    store.upsert(
      makeRow({ model_name: "fleet", spec_name: "other" }),
    );

    const rows = store.findLatestRowsBySpecName("fleet", "nonexistent");
    assertEquals(rows.length, 0);

    store.close();
  },
);

Deno.test(
  "CatalogStore: findLatestRowsBySpecName scopes by namespace",
  () => {
    using tempDb = makeTempDb();
    const store = new CatalogStore(tempDb.path);
    store.upsert(makeRow({
      namespace: "ns-a",
      model_name: "fleet",
      data_name: "item-a",
      spec_name: "runResult",
      model_id: "id-a",
      id: "uuid-a",
    }));
    store.upsert(makeRow({
      namespace: "ns-b",
      model_name: "fleet",
      data_name: "item-b",
      spec_name: "runResult",
      model_id: "id-b",
      id: "uuid-b",
    }));

    const rowsA = store.findLatestRowsBySpecName("fleet", "runResult", "ns-a");
    assertEquals(rowsA.length, 1);
    assertEquals(rowsA[0].data_name, "item-a");

    const rowsAll = store.findLatestRowsBySpecName("fleet", "runResult");
    assertEquals(rowsAll.length, 2);

    store.close();
  },
);

Deno.test(
  "CatalogStore: findLatestRowsBySpecName excludes non-latest rows",
  () => {
    using tempDb = makeTempDb();
    const store = new CatalogStore(tempDb.path);
    store.upsert(
      makeRow({
        model_name: "fleet",
        data_name: "item",
        spec_name: "runResult",
        version: 1,
        is_latest: 0,
        id: "uuid-old",
      }),
    );
    store.upsert(
      makeRow({
        model_name: "fleet",
        data_name: "item",
        spec_name: "runResult",
        version: 2,
        is_latest: 1,
        id: "uuid-new",
      }),
    );

    const rows = store.findLatestRowsBySpecName("fleet", "runResult");
    assertEquals(rows.length, 1);
    assertEquals(rows[0].version, 2);

    store.close();
  },
);

Deno.test("countDuplicateLatest: zero when no duplicates", () => {
  using tempDb = makeTempDb();
  const dbPath = tempDb.path;
  const store = new CatalogStore(dbPath);

  store.upsertNewVersion(makeRow({ version: 1 }));
  store.upsertNewVersion(makeRow({ version: 2 }));

  assertEquals(store.countDuplicateLatest(), 0);
  store.close();
});

Deno.test("countDuplicateLatest: detects duplicates created by plain upsert", () => {
  using tempDb = makeTempDb();
  const dbPath = tempDb.path;
  const store = new CatalogStore(dbPath);

  store.upsert(makeRow({ version: 1, is_latest: 1 }));
  store.upsert(makeRow({ version: 2, is_latest: 1 }));

  assertEquals(store.countDuplicateLatest(), 1);
  store.close();
});

Deno.test("enforceUniqueLatest: demotes stale is_latest rows", () => {
  using tempDb = makeTempDb();
  const dbPath = tempDb.path;
  const store = new CatalogStore(dbPath);

  store.upsert(makeRow({ version: 1, is_latest: 1 }));
  store.upsert(makeRow({ version: 2, is_latest: 1 }));

  assertEquals(store.countDuplicateLatest(), 1);

  const demoted = store.enforceUniqueLatest(computeLatestFlags);
  assertEquals(demoted, 1);
  assertEquals(store.countDuplicateLatest(), 0);

  const latest = store.findLatestRow("test-model-name", "my-data");
  assertEquals(latest?.version, 2);

  store.close();
});

Deno.test("enforceUniqueLatest: demotes is_latest across steps but keeps each step latest", () => {
  using tempDb = makeTempDb();
  const dbPath = tempDb.path;
  const store = new CatalogStore(dbPath);

  // the shape of a catalog written before the single-latest rule: one latest
  // per workflow step
  store.upsert(makeRow({ version: 3, is_latest: 1, step_name: "step-a" }));
  store.upsert(makeRow({ version: 4, is_latest: 1, step_name: "step-b" }));

  assertEquals(store.countDuplicateLatest(), 1);

  const changed = store.enforceUniqueLatest(computeLatestFlags);
  assertEquals(changed, 1);
  assertEquals(store.countDuplicateLatest(), 0);
  assertEquals(flagsByVersion(store), ["3:0:1", "4:1:1"]);

  store.close();
});

Deno.test("enforceUniqueLatest: promotes the highest step latest when no row is latest", () => {
  using tempDb = makeTempDb();
  const dbPath = tempDb.path;
  const store = new CatalogStore(dbPath);

  store.upsert(makeRow({ version: 1, is_latest: 0, is_step_latest: 1 }));
  store.upsert(
    makeRow({ version: 2, is_latest: 0, is_step_latest: 1, step_name: "s" }),
  );

  const changed = store.enforceUniqueLatest(computeLatestFlags);
  assertEquals(changed, 2);
  assertEquals(flagsByVersion(store), ["1:0:0", "2:1:1"]);
  store.close();
});

Deno.test("enforceUniqueLatest: never promotes an unpromoted deferred row", () => {
  using tempDb = makeTempDb();
  const dbPath = tempDb.path;
  const store = new CatalogStore(dbPath);

  store.upsertNewVersion(makeRow({ version: 1 }));
  store.upsert(makeRow({ version: 2, is_latest: 0 }));

  assertEquals(store.enforceUniqueLatest(computeLatestFlags), 0);
  assertEquals(flagsByVersion(store), ["1:1:1", "2:0:0"]);
  store.close();
});

Deno.test("enforceUniqueLatest: no-op when catalog is clean", () => {
  using tempDb = makeTempDb();
  const dbPath = tempDb.path;
  const store = new CatalogStore(dbPath);

  store.upsertNewVersion(makeRow({ version: 1 }));
  store.upsertNewVersion(makeRow({ version: 2 }));

  const demoted = store.enforceUniqueLatest(computeLatestFlags);
  assertEquals(demoted, 0);

  store.close();
});

Deno.test("enforceUniqueLatest: does not demote foreign namespace rows with same model_id and data_name", () => {
  using tempDb = makeTempDb();
  const dbPath = tempDb.path;
  const store = new CatalogStore(dbPath);

  store.upsert(makeRow({ namespace: "local", version: 1, is_latest: 1 }));
  store.bulkUpsertForeign("foreign", [
    makeRow({ namespace: "foreign", version: 3, is_latest: 1 }),
  ]);

  const demoted = store.enforceUniqueLatest(computeLatestFlags);
  assertEquals(demoted, 0);

  const localLatest = store.findLatestRow(
    "test-model-name",
    "my-data",
    "local",
  );
  assertEquals(localLatest?.version, 1);
  const foreignLatest = store.findLatestRow(
    "test-model-name",
    "my-data",
    "foreign",
  );
  assertEquals(foreignLatest?.version, 3);

  store.close();
});

Deno.test("CatalogStore: invalidate advances the generation", () => {
  using tempDb = makeTempDb();
  const store = new CatalogStore(tempDb.path);
  try {
    const before = store.generation();
    store.invalidate();
    assertEquals(store.generation(), before + 1);
  } finally {
    store.close();
  }
});

Deno.test("CatalogStore: markPopulated with a stale generation leaves the catalog unpopulated", () => {
  using tempDb = makeTempDb();
  const store = new CatalogStore(tempDb.path);
  try {
    const generation = store.generation();
    store.invalidate();
    store.markPopulated(generation);
    assertEquals(store.isPopulated(), false);
    store.markPopulated(store.generation());
    assertEquals(store.isPopulated(), true);
  } finally {
    store.close();
  }
});

Deno.test("CatalogStore: another writer's token invalidates once; this catalog's own writes do not", () => {
  const dir = Deno.makeTempDirSync({ prefix: "swamp-catalog-shared-test-" });
  const writers = join(dir, "shared", ".catalog-writers");
  const a = new CatalogStore(join(dir, "a", "_catalog.db"), {
    writeTracker: new SharedDatastoreWriteTracker(writers),
  });
  const b = new CatalogStore(join(dir, "b", "_catalog.db"), {
    writeTracker: new SharedDatastoreWriteTracker(writers),
  });
  try {
    b.markPopulated();
    b.recordLocalWrite();
    assertEquals(b.isPopulated(), true, "own write keeps the catalog");

    a.recordLocalWrite();
    assertEquals(b.isPopulated(), false, "a foreign write invalidates");
    b.markPopulated();
    assertEquals(b.isPopulated(), true, "the same token does not again");
  } finally {
    a.close();
    b.close();
    Deno.removeSync(dir, { recursive: true });
  }
});

Deno.test("CatalogStore: without a tracker, recordLocalWrite writes nothing", () => {
  using tempDb = makeTempDb();
  const dbPath = tempDb.path;
  const store = new CatalogStore(dbPath);
  try {
    store.markPopulated();
    store.recordLocalWrite();
    assertEquals(store.isPopulated(), true);
    assertEquals(
      [...Deno.readDirSync(dirname(dbPath))].map((e) => e.name).filter((n) =>
        n.includes("catalog-writers")
      ),
      [],
    );
  } finally {
    store.close();
  }
});

Deno.test("CatalogStore: a token that cannot be written does not fail the caller", () => {
  const dir = Deno.makeTempDirSync({ prefix: "swamp-catalog-token-fail-" });
  // The writers directory sits under a regular file, so mkdir fails.
  const blocker = join(dir, "not-a-dir");
  Deno.writeTextFileSync(blocker, "");
  const store = new CatalogStore(join(dir, "_catalog.db"), {
    writeTracker: new SharedDatastoreWriteTracker(join(blocker, "writers")),
  });
  try {
    store.recordLocalWrite();
  } finally {
    store.close();
    Deno.removeSync(dir, { recursive: true });
  }
});

Deno.test("CatalogStore: tokens that cannot be read leave the catalog unpopulated instead of failing", () => {
  const dir = Deno.makeTempDirSync({ prefix: "swamp-catalog-token-read-" });
  // The writers "directory" is a regular file, so listing it fails with an
  // error other than NotFound.
  const writers = join(dir, "writers");
  Deno.writeTextFileSync(writers, "");
  const store = new CatalogStore(join(dir, "_catalog.db"), {
    writeTracker: new SharedDatastoreWriteTracker(writers),
  });
  try {
    store.markPopulated();
    assertEquals(store.isPopulated(), false);
  } finally {
    store.close();
    Deno.removeSync(dir, { recursive: true });
  }
});

function makeForward(
  overrides: Partial<RenameForwardRow> = {},
): RenameForwardRow {
  return {
    namespace: "",
    type_normalized: "test-model",
    model_id: "model-001",
    data_name: "old",
    renamed_to: "new",
    ...overrides,
  };
}

Deno.test("CatalogStore.recordRename: records a forward that lookups return", () => {
  using tempDb = makeTempDb();
  const store = new CatalogStore(tempDb.path);
  store.recordRename(makeForward());
  store.recordRename(makeForward({ model_id: "model-002", renamed_to: "b" }));

  assertEquals(
    store.findRenamesFrom("old").map((f) => [f.model_id, f.renamed_to]).sort(),
    [["model-001", "new"], ["model-002", "b"]],
  );
  assertEquals(
    store.findRenameTarget("", "test-model", "model-001", "old"),
    "new",
  );
  assertEquals(
    store.findRenameTarget("", "test-model", "model-001", "new"),
    null,
  );
  assertEquals(store.findRenamesFrom("new"), []);
  store.close();
});

Deno.test("CatalogStore.recordRename: a second rename of the same name replaces the forward", () => {
  using tempDb = makeTempDb();
  const store = new CatalogStore(tempDb.path);
  store.recordRename(makeForward({ renamed_to: "first" }));
  store.recordRename(makeForward({ renamed_to: "second" }));
  assertEquals(store.findRenamesFrom("old").map((f) => f.renamed_to), [
    "second",
  ]);
  store.close();
});

Deno.test("CatalogStore.removeRename: removes only the named forward", () => {
  using tempDb = makeTempDb();
  const store = new CatalogStore(tempDb.path);
  store.recordRename(makeForward());
  store.recordRename(makeForward({ model_id: "model-002" }));
  store.removeRename("", "test-model", "model-001", "old");
  assertEquals(store.findRenamesFrom("old").map((f) => f.model_id), [
    "model-002",
  ]);
  store.close();
});

Deno.test("CatalogStore.upsertNewVersion: writing the old name again ends its forward", () => {
  using tempDb = makeTempDb();
  const store = new CatalogStore(tempDb.path);
  store.recordRename(makeForward());
  store.recordRename(makeForward({ model_id: "model-002" }));

  store.upsertNewVersion(makeRow({ model_id: "model-001", data_name: "old" }));

  assertEquals(
    store.findRenameTarget("", "test-model", "model-001", "old"),
    null,
  );
  assertEquals(
    store.findRenameTarget("", "test-model", "model-002", "old"),
    "new",
    "a forward under another model is untouched",
  );
  store.close();
});

Deno.test("CatalogStore.upsert and bulkUpsert: leave forwards alone", () => {
  using tempDb = makeTempDb();
  const store = new CatalogStore(tempDb.path);
  store.recordRename(makeForward());
  store.upsert(makeRow({ data_name: "old" }));
  store.bulkUpsert([makeRow({ data_name: "old", version: 2 })]);
  assertEquals(
    store.findRenameTarget("", "test-model", "model-001", "old"),
    "new",
  );
  store.close();
});

Deno.test("CatalogStore.mergeRenames: adds and replaces forwards, keeping the rest", () => {
  using tempDb = makeTempDb();
  const store = new CatalogStore(tempDb.path);
  store.recordRename(makeForward({ data_name: "unseen", renamed_to: "u2" }));
  store.recordRename(makeForward({ data_name: "moved", renamed_to: "before" }));

  store.mergeRenames([
    makeForward({ data_name: "moved", renamed_to: "after" }),
    makeForward({ data_name: "fresh", renamed_to: "f2" }),
  ]);

  const target = (name: string) =>
    store.findRenameTarget("", "test-model", "model-001", name);
  assertEquals(target("unseen"), "u2", "a forward the batch omits survives");
  assertEquals(target("moved"), "after");
  assertEquals(target("fresh"), "f2");
  store.close();
});

Deno.test("CatalogStore: a schema version change drops recorded forwards", () => {
  using tempDb = makeTempDb();
  const dbPath = tempDb.path;
  const store = new CatalogStore(dbPath);
  store.recordRename(makeForward());
  store.markPopulated();
  store.close();

  const db = new DatabaseSync(dbPath);
  db.exec(
    "INSERT OR REPLACE INTO catalog_meta (key, value) VALUES ('schema_version', '4')",
  );
  db.close();

  const reopened = new CatalogStore(dbPath);
  assertEquals(reopened.findRenamesFrom("old"), []);
  assertEquals(reopened.isPopulated(), false, "populated cleared for backfill");
  reopened.close();
});

Deno.test("CatalogStore.versionKeys: lists the published rows of one namespace, or of one group of it, never pending or foreign rows (swamp-club#3955)", () => {
  using tempDb = makeTempDb();
  const store = new CatalogStore(tempDb.path);
  try {
    store.upsert(makeRow({ id: "a1", version: 1, is_latest: 0, size: 10 }));
    store.upsert(makeRow({ id: "a2", version: 2, size: 20 }));
    store.upsert(
      makeRow({
        id: "a3",
        version: 3,
        is_latest: 0,
        is_pending: 1,
        pending_pid: 1,
        pending_host: "h",
      }),
    );
    store.upsert(makeRow({ id: "b1", data_name: "other-data", size: 5 }));
    store.upsert(makeRow({ id: "f1", namespace: "foreign", version: 7 }));

    const keys = (rows: ReturnType<CatalogStore["versionKeys"]>) =>
      rows.map((r) => `${r.data_name}@${r.version}:${r.is_latest}:${r.size}`);
    assertEquals(keys(store.versionKeys("")), [
      "my-data@1:0:10",
      "my-data@2:1:20",
      "other-data@1:1:5",
    ]);
    assertEquals(
      keys(
        store.versionKeys("", {
          typeNormalized: "test-model",
          modelId: "model-001",
          dataName: "my-data",
        }),
      ),
      ["my-data@1:0:10", "my-data@2:1:20"],
    );
    assertEquals(store.versionKeys("")[0].model_name, "test-model-name");
    assertEquals(keys(store.versionKeys("foreign")), ["my-data@7:1:256"]);
  } finally {
    store.close();
  }
});

Deno.test("CatalogStore.dataNameCounts: counts each name's rows in one namespace, flags pending names, and lists names only a forward indexes", () => {
  using tempDb = makeTempDb();
  const store = new CatalogStore(tempDb.path);
  try {
    store.upsert(makeRow({ id: "a1", version: 1, is_latest: 0 }));
    store.upsert(makeRow({ id: "a2", version: 2 }));
    store.upsert(
      makeRow({
        id: "p1",
        data_name: "in-flight",
        is_pending: 1,
        pending_pid: 1,
        pending_host: "h",
      }),
    );
    store.upsert(makeRow({ id: "f1", namespace: "foreign", version: 7 }));
    store.recordRename(makeForward());
    store.recordRename(makeForward({ namespace: "foreign", data_name: "x" }));

    const counts = store.dataNameCounts("").map((n) =>
      `${n.type_normalized}/${n.model_id}/${n.data_name}:${n.rows}:${n.pending}`
    );
    assertEquals(counts, [
      "test-model/model-001/in-flight:1:true",
      "test-model/model-001/my-data:2:false",
      "test-model/model-001/old:0:false",
    ]);
    assertEquals(
      store.dataNameCounts("foreign").map((n) => `${n.data_name}:${n.rows}`),
      ["my-data:1", "x:0"],
    );
  } finally {
    store.close();
  }
});

Deno.test("CatalogStore.iterateSorted: pages past ITERATE_PAGE_SIZE by keyset in a total order, ties crossing page boundaries (swamp-club#4177)", () => {
  using tempDb = makeTempDb();
  const store = new CatalogStore(tempDb.path);
  try {
    // Pages of 1000 then 2000 rows: both boundaries fall inside a tie.
    const count = ITERATE_PAGE_SIZE * 3 + 7;
    for (let i = 0; i < count; i++) {
      store.upsert(makeRow({
        data_name: `d${String(i).padStart(5, "0")}`,
        id: crypto.randomUUID(),
        tags: JSON.stringify({
          startedAt: String(Math.floor(i / 3)).padStart(5, "0"),
        }),
      }));
    }
    const rows = [...store.iterateSorted("is_latest = ?", [1], {
      tagKey: "startedAt",
      direction: "desc",
    })];
    assertEquals(rows.length, count);
    assertEquals(new Set(rows.map((r) => r.row.data_name)).size, count);
    for (let i = 1; i < rows.length; i++) {
      const [prev, next] = [rows[i - 1], rows[i]];
      assert(
        prev.sortKey > next.sortKey ||
          (prev.sortKey === next.sortKey &&
            prev.row.data_name > next.row.data_name),
      );
    }
    assertEquals("sort_key" in rows[0].row, false);
  } finally {
    store.close();
  }
});

Deno.test("CatalogStore.iterateSorted: starts after a position, sorts a missing tag as empty (swamp-club#4177)", () => {
  using tempDb = makeTempDb();
  const store = new CatalogStore(tempDb.path);
  try {
    store.upsert(makeRow({ data_name: "a", id: "1", tags: '{"k":"2"}' }));
    store.upsert(makeRow({ data_name: "b", id: "2", tags: "{}" }));
    store.upsert(makeRow({ data_name: "c", id: "3", tags: '{"k":"1"}' }));
    // A row whose tags are not JSON sorts as empty instead of failing.
    store.upsert(makeRow({ data_name: "d", id: "4", tags: "not json" }));
    const names = (
      after?: { key: string; id: [string, string, string, string, number] },
    ) =>
      [...store.iterateSorted("", [], { tagKey: "k", direction: "asc", after })]
        .map((r) => `${r.row.data_name}=${r.sortKey}`);

    assertEquals(names(), ["b=", "d=", "c=1", "a=2"]);
    assertEquals(
      names({ key: "1", id: ["", "test-model", "model-001", "c", 1] }),
      ["a=2"],
    );
    const byCreated = [...store.iterateSorted("", [], {
      tagKey: null,
      direction: "desc",
    })];
    assertEquals(byCreated[0].sortKey, "2026-01-01T00:00:00.000Z");
    assertThrows(
      () => [
        ...store.iterateSorted("", [], { tagKey: 'a"b', direction: "asc" }),
      ],
      Error,
      "Invalid sort tag key",
    );
  } finally {
    store.close();
  }
});

Deno.test("CatalogStore.iterateSorted: sorts by size as a number and pages after a size position", () => {
  using tempDb = makeTempDb();
  const store = new CatalogStore(tempDb.path);
  try {
    // 9 and 10 differ in digit count, so a text comparison would misorder them
    for (const [name, size] of [["a", 10], ["b", 9], ["c", 1000], ["d", 9]]) {
      store.upsert(
        makeRow({
          data_name: name as string,
          id: name as string,
          size: size as number,
        }),
      );
    }
    const names = (
      direction: "asc" | "desc",
      after?: { key: string; id: [string, string, string, string, number] },
    ) =>
      [...store.iterateSorted("", [], {
        tagKey: null,
        column: "size",
        direction,
        after,
      })].map((r) => r.row.data_name);

    assertEquals(names("asc"), ["b", "d", "a", "c"]);
    assertEquals(names("desc"), ["c", "a", "d", "b"]);
    const [first] = [...store.iterateSorted("", [], {
      tagKey: null,
      column: "size",
      direction: "desc",
    })];
    assertEquals(
      names("desc", {
        key: first.sortKey,
        id: ["", "test-model", "model-001", "c", 1],
      }),
      ["a", "d", "b"],
    );
  } finally {
    store.close();
  }
});

function countPrepares(run: () => void): number {
  const prepare = DatabaseSync.prototype.prepare;
  let count = 0;
  DatabaseSync.prototype.prepare = function (
    this: DatabaseSync,
    ...args: Parameters<typeof prepare>
  ) {
    count++;
    return prepare.apply(this, args);
  };
  try {
    run();
  } finally {
    DatabaseSync.prototype.prepare = prepare;
  }
  return count;
}

function applyEveryAction(
  store: CatalogStore,
  from: number,
  to: number,
): void {
  store.applyInTransaction((writer) => {
    for (let i = from; i < to; i++) {
      const kept = `kept-${i}`;
      writer.upsertNewVersion(makeRow({ data_name: kept, version: 1 }));
      writer.upsertNewVersion(makeRow({ data_name: kept, version: 2 }));
      writer.removeVersion(
        "",
        "test-model",
        "model-001",
        kept,
        2,
        computeLatestFlags,
      );
      writer.recordRename({
        namespace: "",
        type_normalized: "test-model",
        model_id: "model-001",
        data_name: kept,
        renamed_to: `${kept}-new`,
      });
      const gone = `gone-${i}`;
      writer.upsertNewVersion(makeRow({ data_name: gone, version: 1 }));
      writer.recordRename({
        namespace: "",
        type_normalized: "test-model",
        model_id: "model-001",
        data_name: gone,
        renamed_to: `${gone}-new`,
      });
      writer.removeRename("", "test-model", "model-001", gone);
      writer.remove("", "test-model", "model-001", gone);
    }
  });
}

function assertEveryActionApplied(store: CatalogStore, names: number): void {
  const rows = [...store.iterate()];
  assertEquals(rows.length, names);
  for (let i = 0; i < names; i++) {
    const row = rows.find((r) => r.data_name === `kept-${i}`);
    assertEquals(row?.version, 1);
    assertEquals(row?.is_latest, 1);
    assertEquals(row?.is_step_latest, 1);
    assertEquals(
      store.findRenameTarget("", "test-model", "model-001", `kept-${i}`),
      `kept-${i}-new`,
    );
    assertEquals(
      store.findRenameTarget("", "test-model", "model-001", `gone-${i}`),
      null,
    );
  }
}

Deno.test("CatalogStore.applyInTransaction: prepares the same statements however many actions it applies", () => {
  const prepared = [10, 200].map((names) => {
    using tempDb = makeTempDb();
    const store = new CatalogStore(tempDb.path);
    try {
      const count = countPrepares(() => applyEveryAction(store, 0, names));
      assertEveryActionApplied(store, names);
      return count;
    } finally {
      store.close();
    }
  });
  assertEquals(prepared[0], prepared[1]);
});

Deno.test("CatalogStore.applyInTransaction: applies every action after vacuum reopens the connection", () => {
  using tempDb = makeTempDb();
  const store = new CatalogStore(tempDb.path);
  try {
    applyEveryAction(store, 0, 3);
    assertEquals(store.vacuum(), true);
    applyEveryAction(store, 3, 6);
    assertEveryActionApplied(store, 6);
  } finally {
    store.close();
  }
});

Deno.test("CatalogStore.upsertNewVersion: sees a higher version another connection wrote after its last call", () => {
  using tempDb = makeTempDb();
  const store = new CatalogStore(tempDb.path);
  const other = new CatalogStore(tempDb.path);
  try {
    store.upsertNewVersion(makeRow({ version: 1 }));
    other.upsertNewVersion(makeRow({ version: 3 }));
    store.upsertNewVersion(makeRow({ version: 2 }));
    const flags = [...store.iterate()]
      .sort((a, b) => a.version - b.version)
      .map((row) => [row.version, row.is_latest]);
    assertEquals(flags, [[1, 0], [2, 0], [3, 1]]);
  } finally {
    other.close();
    store.close();
  }
});

const NAME_A = {
  namespace: "",
  type_normalized: "test-model",
  model_id: "model-001",
  data_name: "a",
};

function dirtyOf(store: CatalogStore): string[] {
  return store.dirtyNames().map((name) => name.data_name);
}

Deno.test("CatalogStore.ensureDirtyTracking: any connection's insert, update or delete of a name's rows or forwards marks it, from the time tracking started (swamp-club#4581)", () => {
  using tempDb = makeTempDb();
  const store = new CatalogStore(tempDb.path);
  const other = new CatalogStore(tempDb.path);
  try {
    assertEquals(store.dirtyTrackingSince(), undefined);
    store.ensureDirtyTracking(1_000);
    store.ensureDirtyTracking(2_000);
    assertEquals(store.dirtyTrackingSince(), 1_000);
    other.upsertNewVersion(makeRow({ data_name: "a" }));
    other.recordRename({ ...NAME_A, data_name: "b", renamed_to: "c" });
    assertEquals(dirtyOf(store), ["a", "b"]);
    store.forgetDirty([NAME_A, { ...NAME_A, data_name: "b" }]);
    other.removeVersion(
      "",
      "test-model",
      "model-001",
      "a",
      1,
      computeLatestFlags,
    );
    other.removeRename("", "test-model", "model-001", "b");
    assertEquals(dirtyOf(store), ["a", "b"]);
  } finally {
    other.close();
    store.close();
  }
});

Deno.test("CatalogStore.ensureDirtyTracking: a migration that drops the catalog drops the triggers, so tracking reads as missing until it starts again (swamp-club#4581)", () => {
  using tempDb = makeTempDb();
  let store = new CatalogStore(tempDb.path);
  store.ensureDirtyTracking(1_000);
  store.close();
  const db = new DatabaseSync(tempDb.path);
  try {
    db.prepare(
      "UPDATE catalog_meta SET value = 'stale' WHERE key = 'schema_version'",
    ).run();
  } finally {
    db.close();
  }
  store = new CatalogStore(tempDb.path);
  try {
    assertEquals(store.dirtyTrackingSince(), undefined);
    store.ensureDirtyTracking(5_000);
    assertEquals(store.dirtyTrackingSince(), 5_000);
  } finally {
    store.close();
  }
});

Deno.test("CatalogStore.applyInTransaction: committed work marks no name and leaves a dirty name dirty, and the next write of any connection marks again (swamp-club#4581)", () => {
  using tempDb = makeTempDb();
  const store = new CatalogStore(tempDb.path);
  const other = new CatalogStore(tempDb.path);
  try {
    store.ensureDirtyTracking(1_000);
    store.upsertNewVersion(makeRow({ data_name: "dirty" }));
    store.applyInTransaction((writer) => {
      writer.upsertNewVersion(makeRow({ data_name: "dirty", version: 2 }));
      writer.upsertNewVersion(makeRow({ data_name: "clean", version: 1 }));
      writer.removeVersion(
        "",
        "test-model",
        "model-001",
        "clean",
        1,
        computeLatestFlags,
      );
      writer.recordRename({ ...NAME_A, data_name: "moved", renamed_to: "z" });
    }, { committed: true });
    assertEquals(dirtyOf(store), ["dirty"]);
    other.upsertNewVersion(makeRow({ data_name: "later" }));
    store.upsertNewVersion(makeRow({ data_name: "own" }));
    assertEquals(dirtyOf(store), ["dirty", "later", "own"]);
    store.applyInTransaction((writer) => {
      writer.clearNames([{ ...NAME_A, data_name: "dirty" }], () => true);
      writer.forgetDirty([{ ...NAME_A, data_name: "dirty" }]);
    }, { committed: true });
    assertEquals(dirtyOf(store), ["later", "own"]);
    const db = new DatabaseSync(tempDb.path, { readOnly: true });
    try {
      assertEquals(
        db.prepare(
          "SELECT key FROM catalog_meta WHERE key = 'dirty_suppressed'",
        ).all(),
        [],
      );
    } finally {
      db.close();
    }
  } finally {
    other.close();
    store.close();
  }
});

Deno.test("CatalogStore.applyInTransaction: committed work that fails leaves no suppression behind (swamp-club#4581)", () => {
  using tempDb = makeTempDb();
  const store = new CatalogStore(tempDb.path);
  try {
    store.ensureDirtyTracking(1_000);
    assertThrows(() =>
      store.applyInTransaction(() => {
        throw new Error("failed part way");
      }, { committed: true })
    );
    store.upsertNewVersion(makeRow({ data_name: "after" }));
    assertEquals(dirtyOf(store), ["after"]);
  } finally {
    store.close();
  }
});

Deno.test("CatalogStore.clearNames: removes only the rows and forwards clears picks, of the names given (swamp-club#4581)", () => {
  using tempDb = makeTempDb();
  const store = new CatalogStore(tempDb.path);
  try {
    store.upsertNewVersion(makeRow({ data_name: "a", version: 1 }));
    store.upsertNewVersion(makeRow({ data_name: "a", version: 2 }));
    store.upsertNewVersion(makeRow({ data_name: "b", version: 1 }));
    store.recordRename({ ...NAME_A, renamed_to: "z" });
    store.applyInTransaction((writer) =>
      writer.clearNames([NAME_A], (row) => row.version !== 1)
    );
    assertEquals(
      [...store.iterate()].map((row) => `${row.data_name}@${row.version}`),
      ["a@1", "b@1"],
    );
    assertEquals(
      store.findRenameTarget("", "test-model", "model-001", "a"),
      null,
    );
  } finally {
    store.close();
  }
});

Deno.test("CatalogStore.releaseDirty: a clean end forgets every name no unlanded commit pins, and a pin stays until its commit is found landed (swamp-club#4581)", () => {
  using tempDb = makeTempDb();
  const store = new CatalogStore(tempDb.path);
  try {
    store.ensureDirtyTracking(1_000);
    for (const name of ["a", "b", "c"]) {
      store.upsertNewVersion(makeRow({ data_name: name }));
    }
    const pin = { ...NAME_A, partition: "p", txn_id: "t1" };
    store.releaseDirty([pin], []);
    assertEquals(dirtyOf(store), ["a"]);
    // the entry left the outbox without landing: its pin stays
    store.releaseDirty([], []);
    assertEquals(dirtyOf(store), ["a"]);
    assertEquals(store.dirtyPins().length, 1);
    store.releaseDirty([], [{ partition: "p", txn_id: "t1" }]);
    assertEquals(dirtyOf(store), []);
    assertEquals(store.dirtyPins(), []);
  } finally {
    store.close();
  }
});

Deno.test("CatalogStore.releaseDirty: a pinned name is dirty even when its commit's write changed no catalog row, until the commit is found landed (swamp-club#4723)", () => {
  using tempDb = makeTempDb();
  const store = new CatalogStore(tempDb.path);
  try {
    store.ensureDirtyTracking(1_000);
    assertEquals(dirtyOf(store), []);
    const pin = { ...NAME_A, partition: "p", txn_id: "t1" };
    store.releaseDirty([pin], []);
    assertEquals(dirtyOf(store), ["a"]);
    // the entry is still queued at the next clean end
    store.releaseDirty([pin], []);
    assertEquals(dirtyOf(store), ["a"]);
    store.releaseDirty([], [{ partition: "p", txn_id: "t1" }]);
    assertEquals(dirtyOf(store), []);
    assertEquals(store.dirtyPins(), []);
  } finally {
    store.close();
  }
});

Deno.test("CatalogStore.forgetAllDirty: forgets every name and pin and the owed full recovery (swamp-club#4581)", () => {
  using tempDb = makeTempDb();
  const store = new CatalogStore(tempDb.path);
  try {
    store.ensureDirtyTracking(1_000);
    store.upsertNewVersion(makeRow({ data_name: "a" }));
    store.releaseDirty([{ ...NAME_A, partition: "p", txn_id: "t" }], []);
    store.markFullRecoveryRequired();
    assert(store.fullRecoveryRequired());
    store.forgetAllDirty();
    assertEquals(dirtyOf(store), []);
    assertEquals(store.dirtyPins(), []);
    assertEquals(store.fullRecoveryRequired(), false);
  } finally {
    store.close();
  }
});

Deno.test("CatalogStore.vacuum: keeps the dirty-name triggers and marks no name by copying the rows (swamp-club#4581)", () => {
  using tempDb = makeTempDb();
  const store = new CatalogStore(tempDb.path);
  try {
    store.ensureDirtyTracking(1_000);
    store.upsertNewVersion(makeRow({ data_name: "a" }));
    store.upsertNewVersion(makeRow({ data_name: "b" }));
    store.forgetDirty([{ ...NAME_A, data_name: "b" }]);
    assertEquals(store.vacuum(), true);
    assertEquals(dirtyOf(store), ["a"]);
    assertEquals(store.dirtyTrackingSince(), 1_000);
    store.upsertNewVersion(makeRow({ data_name: "c" }));
    assertEquals(dirtyOf(store), ["a", "c"]);
  } finally {
    store.close();
  }
});

Deno.test("CatalogStore: clearing an earlier version's flags seeks the flagged rows, so a name's history replays in linear time (swamp-club#4677)", () => {
  using tempDb = makeTempDb();
  const store = new CatalogStore(tempDb.path);
  try {
    for (let version = 1; version <= 200; version++) {
      store.upsertNewVersion(
        makeRow({ version, step_name: version % 2 ? "a" : "" }),
      );
    }
    const db = (store as unknown as { db: DatabaseSync }).db;
    const group =
      "namespace = ? AND type_normalized = ? AND model_id = ? AND data_name = ?";
    const plans = [
      `UPDATE catalog INDEXED BY idx_catalog_is_latest SET is_latest = 0 WHERE ${group} AND version < ? AND is_latest = 1`,
      `UPDATE catalog SET is_step_latest = 0 WHERE ${group} AND version < ? AND (step_name = ? OR ? = '' OR step_name = '') AND is_step_latest = 1`,
    ].map((sql) =>
      (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(
        ...["", "test-model", "model-001", "my-data", 100, "a", "a"].slice(
          0,
          (sql.match(/\?/g) ?? []).length,
        ),
      ) as { detail: string }[]).map((row) => row.detail).join(" ")
    );
    assertStringIncludes(plans[0], "idx_catalog_is_latest");
    assertStringIncludes(plans[1], "idx_catalog_group_step_latest_version");
  } finally {
    store.close();
  }
});

Deno.test("CatalogStore: the spec-latest filters seek a row's newer versions by primary key, so a read by spec never scans the catalog once per row", () => {
  using tempDb = makeTempDb();
  const store = new CatalogStore(tempDb.path);
  try {
    for (let version = 1; version <= 200; version++) {
      store.upsertNewVersion(
        makeRow({ version, spec_name: version % 2 ? "metrics" : "server" }),
      );
    }
    const db = (store as unknown as { db: DatabaseSync }).db;
    for (const filter of [SPEC_LATEST_ROWS, SPEC_STEP_LATEST_ROWS]) {
      const plan = (db.prepare(
        `EXPLAIN QUERY PLAN SELECT * FROM catalog WHERE spec_name = ? AND ${filter}`,
      ).all("metrics") as { detail: string }[]).map((row) => row.detail);
      const newer = plan.filter((detail) => detail.includes("newer"));
      assertEquals(newer.length, 1, plan.join(" | "));
      assertStringIncludes(newer[0], "SEARCH newer USING");
      assertStringIncludes(
        newer[0],
        "namespace=? AND type_normalized=? AND model_id=? AND data_name=? AND version>?",
      );
    }
  } finally {
    store.close();
  }
});

Deno.test("CatalogStore.releaseUnit: forgets the unit's scopes and its names' dirty marks, unless a pin or another unit's scope holds the name (swamp-club#4677)", () => {
  using tempDb = makeTempDb();
  const store = new CatalogStore(tempDb.path);
  try {
    store.ensureDirtyTracking(1_000);
    store.ensureTouchedTracking(1_000);
    for (const name of ["a", "b", "c", "d"]) {
      store.upsertNewVersion(makeRow({ data_name: name }));
    }
    const db = (store as unknown as { db: DatabaseSync }).db;
    const touch = (unit: string, name: string) =>
      db.prepare(
        "INSERT INTO catalog_touched (unit_id, namespace, scope, type_normalized, model_id, data_name) VALUES (?, '', ?, 'test-model', 'model-001', ?)",
      ).run(unit, `data/test-model/model-001/${name}`, name);
    touch("u1", "a");
    touch("u1", "b");
    touch("u2", "b");
    store.releaseDirty(
      [{
        namespace: "",
        type_normalized: "test-model",
        model_id: "model-001",
        data_name: "c",
        partition: "p",
        txn_id: "t",
      }],
      [],
      ["u1", "u2"],
    );
    for (const name of ["a", "b", "c", "d"]) {
      store.upsertNewVersion(makeRow({ data_name: name, version: 2 }));
    }
    const name = (data_name: string) => ({
      namespace: "",
      type_normalized: "test-model",
      model_id: "model-001",
      data_name,
    });
    store.releaseUnit("u1", [name("c"), name("d")]);
    assertEquals(
      store.dirtyNames().map((n) => n.data_name),
      ["b", "c"],
      "b by u2's scope, c by its pin",
    );
    assertEquals(store.touchedScopes().map((row) => row.unit_id), ["u2"]);
    store.releaseUnit("u2", []);
    assertEquals(store.dirtyNames().map((n) => n.data_name), ["c"]);
    assertEquals(store.touchedScopes(), []);
  } finally {
    store.close();
  }
});

Deno.test("CatalogStore.releaseDirty: keeps the touched scopes of units whose commits have not landed, and the names they hold (swamp-club#4677)", () => {
  using tempDb = makeTempDb();
  const store = new CatalogStore(tempDb.path);
  try {
    store.ensureDirtyTracking(1_000);
    store.ensureTouchedTracking(1_000);
    store.upsertNewVersion(makeRow({ data_name: "kept" }));
    store.upsertNewVersion(makeRow({ data_name: "gone" }));
    const db = (store as unknown as { db: DatabaseSync }).db;
    for (const [unit, name] of [["pending", "kept"], ["landed", "gone"]]) {
      db.prepare(
        "INSERT INTO catalog_touched (unit_id, namespace, scope, type_normalized, model_id, data_name) VALUES (?, '', ?, 'test-model', 'model-001', ?)",
      ).run(unit, `data/test-model/model-001/${name}`, name);
    }
    store.releaseDirty([], [], ["pending"]);
    assertEquals(store.touchedScopes().map((row) => row.unit_id), ["pending"]);
    assertEquals(store.dirtyNames().map((n) => n.data_name), ["kept"]);
    store.forgetAllDirty();
    assertEquals(store.touchedScopes(), []);
  } finally {
    store.close();
  }
});

function seedVersions(
  store: CatalogStore,
  dataName: string,
  count: number,
  gc: string,
  overrides: Partial<CatalogRow> = {},
): void {
  for (let version = 1; version <= count; version++) {
    store.upsert(makeRow({
      data_name: dataName,
      version,
      garbage_collection: gc,
      is_latest: version === count ? 1 : 0,
      ...overrides,
    }));
  }
}

Deno.test("CatalogStore.namesOverDeclaredLimit: lists names above an integer limit or with a duration, never an unknown one", () => {
  using tempDb = makeTempDb();
  const store = new CatalogStore(tempDb.path);
  seedVersions(store, "over", 5, "3");
  seedVersions(store, "at", 3, "3");
  seedVersions(store, "duration", 2, "1d");
  seedVersions(store, "single", 1, "1d");
  seedVersions(store, "unknown", 9, "");
  seedVersions(store, "other-ns", 9, "1", { namespace: "team" });
  assertEquals(
    store.namesOverDeclaredLimit("", 10).map((r) => [
      r.data_name,
      r.garbage_collection,
      r.versions,
    ]),
    [["duration", "1d", 2], ["over", "3", 5]],
  );
  store.close();
});

Deno.test("CatalogStore.namesOverDeclaredLimit: judges a name by its newest version's declaration and skips pending rows", () => {
  using tempDb = makeTempDb();
  const store = new CatalogStore(tempDb.path);
  seedVersions(store, "raised", 5, "2");
  store.upsert(makeRow({
    data_name: "raised",
    version: 6,
    garbage_collection: "10",
  }));
  seedVersions(store, "pending", 2, "1");
  store.upsert(makeRow({
    data_name: "pending",
    version: 3,
    garbage_collection: "1",
    is_pending: 1,
  }));
  assertEquals(
    store.namesOverDeclaredLimit("", 10).map((r) => [r.data_name, r.versions]),
    [["pending", 2]],
  );
  store.close();
});

Deno.test("CatalogStore.namesOverDeclaredLimit: pages in key order after a name", () => {
  using tempDb = makeTempDb();
  const store = new CatalogStore(tempDb.path);
  for (const name of ["a", "b", "c", "d"]) seedVersions(store, name, 3, "1");
  const first = store.namesOverDeclaredLimit("", 2);
  assertEquals(first.map((r) => r.data_name), ["a", "b"]);
  const last = first[first.length - 1];
  assertEquals(
    store.namesOverDeclaredLimit("", 2, {
      typeNormalized: last.type_normalized,
      modelId: last.model_id,
      dataName: last.data_name,
    }).map((r) => r.data_name),
    ["c", "d"],
  );
  store.close();
});

Deno.test("CatalogStore.versionTimes: lists one name's published versions with time and size", () => {
  using tempDb = makeTempDb();
  const store = new CatalogStore(tempDb.path);
  seedVersions(store, "log", 2, "1d");
  store.upsert(makeRow({ data_name: "log", version: 3, is_pending: 1 }));
  assertEquals(
    store.versionTimes("", "test-model", "model-001", "log").map((v) =>
      v.version
    ),
    [1, 2],
  );
  store.close();
});

Deno.test("CatalogStore.versionRowCounts: counts each name's version rows, and none for a name it lacks", () => {
  using tempDb = makeTempDb();
  const store = new CatalogStore(tempDb.path);
  try {
    store.upsert(makeRow({ version: 1, is_latest: 0 }));
    store.upsert(makeRow({ version: 2 }));
    store.upsert(makeRow({ data_name: "other", id: "data-uuid-002" }));
    const name = (data_name: string) => ({
      namespace: "",
      type_normalized: "test-model",
      model_id: "model-001",
      data_name,
    });
    assertEquals(
      store.versionRowCounts([name("my-data"), name("other"), name("absent")]),
      [2, 1, 0],
    );
  } finally {
    store.close();
  }
});

Deno.test("CatalogStore.touchedScopes: reads an older swamp's table, without the writer column, and leaves it as it is", () => {
  using tempDb = makeTempDb();
  const store = new CatalogStore(tempDb.path);
  try {
    const db = (store as unknown as { db: DatabaseSync }).db;
    db.exec(
      "CREATE TABLE catalog_touched (id INTEGER PRIMARY KEY, unit_id TEXT NOT NULL, namespace TEXT NOT NULL, scope TEXT NOT NULL, type_normalized TEXT NOT NULL DEFAULT '', model_id TEXT NOT NULL DEFAULT '', data_name TEXT NOT NULL DEFAULT '', UNIQUE (unit_id, namespace, scope))",
    );
    db.prepare(
      "INSERT INTO catalog_touched (unit_id, namespace, scope) VALUES ('u', '', 'data/t/m/n')",
    ).run();
    assertEquals(
      store.touchedScopes().map((row) => [row.unit_id, row.instance]),
      [["u", ""]],
    );
    const columns = (db.prepare("PRAGMA table_info(catalog_touched)").all() as {
      name: string;
    }[]).map((c) => c.name);
    assertEquals(columns.includes("instance"), false, "a read adds no column");
  } finally {
    store.close();
  }
});

function rowsWritten(store: CatalogStore, run: () => void): number {
  const db = (store as unknown as { db: DatabaseSync }).db;
  const total = () =>
    (db.prepare("SELECT total_changes() AS n").get() as { n: number }).n;
  const before = total();
  run();
  return total() - before;
}

function storedRows(store: CatalogStore): CatalogRow[] {
  return [...store.iterate()].sort((a, b) =>
    a.data_name.localeCompare(b.data_name) || a.version - b.version
  );
}

Deno.test("CatalogStore.applyInTransaction: insertNameRows writes each row of a name holding none once, flagged as upsertNewVersion flags them (swamp-club#5122)", () => {
  using oneByOne = makeTempDb();
  using together = makeTempDb();
  const expected = new CatalogStore(oneByOne.path);
  const store = new CatalogStore(together.path);
  try {
    const rows = [
      makeRow({ version: 1 }),
      makeRow({ version: 2, step_name: "a" }),
      makeRow({ version: 3, step_name: "b" }),
      makeRow({ version: 4, step_name: "a" }),
    ];
    expected.applyInTransaction((writer) => {
      for (const row of rows) writer.upsertNewVersion(row);
    });
    const written = rowsWritten(
      store,
      () =>
        store.applyInTransaction((writer) =>
          writer.insertNameRows(rows, computeLatestFlags)
        ),
    );
    assertEquals(storedRows(store), storedRows(expected));
    assertEquals(written, rows.length);
  } finally {
    expected.close();
    store.close();
  }
});

Deno.test("CatalogStore.applyInTransaction: insertNameRows writes the rows of a name holding some as upsertNewVersion does (swamp-club#5122)", () => {
  using oneByOne = makeTempDb();
  using together = makeTempDb();
  const expected = new CatalogStore(oneByOne.path);
  const store = new CatalogStore(together.path);
  try {
    const held = makeRow({ version: 5 });
    const rows = [makeRow({ version: 3 }), makeRow({ version: 7 })];
    expected.upsertNewVersion(held);
    store.upsertNewVersion(held);
    expected.applyInTransaction((writer) => {
      for (const row of rows) writer.upsertNewVersion(row);
    });
    store.applyInTransaction((writer) =>
      writer.insertNameRows(rows, computeLatestFlags)
    );
    assertEquals(storedRows(store), storedRows(expected));
  } finally {
    expected.close();
    store.close();
  }
});

Deno.test("CatalogStore.applyInTransaction: insertNameRows ends the name's forward, keeps a version's last row, and refuses rows of two names (swamp-club#5122)", () => {
  using tempDb = makeTempDb();
  const store = new CatalogStore(tempDb.path);
  try {
    store.recordRename({
      namespace: "",
      type_normalized: "test-model",
      model_id: "model-001",
      data_name: "my-data",
      renamed_to: "elsewhere",
    });
    store.applyInTransaction((writer) =>
      writer.insertNameRows([
        makeRow({ version: 1, size: 1 }),
        makeRow({ version: 1, size: 2 }),
      ], computeLatestFlags)
    );
    assertEquals(
      store.findRenameTarget("", "test-model", "model-001", "my-data"),
      null,
    );
    assertEquals(
      storedRows(store).map((r) => [r.version, r.size, r.is_latest]),
      [[1, 2, 1]],
    );
    assertThrows(() =>
      store.applyInTransaction((writer) =>
        writer.insertNameRows([
          makeRow({ data_name: "one" }),
          makeRow({ data_name: "two" }),
        ], computeLatestFlags)
      )
    );
    assertEquals(storedRows(store).length, 1);
  } finally {
    store.close();
  }
});

Deno.test("CatalogStore: keeps its temporary storage in memory (swamp-club#5122)", () => {
  using tempDb = makeTempDb();
  const store = new CatalogStore(tempDb.path);
  try {
    const db = (store as unknown as { db: DatabaseSync }).db;
    assertEquals(
      (db.prepare("PRAGMA temp_store").get() as { temp_store: number })
        .temp_store,
      2,
    );
  } finally {
    store.close();
  }
});

Deno.test("CatalogStore.replaceModelRows: one behavior's rows and forwards become the given ones, flagged, leaving other behaviors, pending rows and the generation alone", () => {
  using tempDb = makeTempDb();
  const store = new CatalogStore(tempDb.path);
  try {
    store.upsertNewVersion(makeRow({ data_name: "kept", version: 1 }));
    store.upsertNewVersion(makeRow({ data_name: "removed", version: 1 }));
    store.upsert(
      makeRow({ data_name: "kept", version: 3, is_latest: 0, is_pending: 1 }),
    );
    store.upsertNewVersion(
      makeRow({ model_id: "model-002", data_name: "other", version: 1 }),
    );
    store.recordRename(makeForward({ data_name: "gone", renamed_to: "x" }));
    store.recordRename(
      makeForward({ model_id: "model-002", data_name: "o", renamed_to: "p" }),
    );
    store.markPopulated();
    const generation = store.generation();

    const replaced = store.replaceModelRows(
      { namespace: "", typeNormalized: "test-model", modelId: "model-001" },
      [
        makeRow({ data_name: "kept", version: 1, is_latest: 1 }),
        makeRow({ data_name: "kept", version: 2, is_latest: 1 }),
        makeRow({ data_name: "kept", version: 3, is_latest: 1 }),
        makeRow({ data_name: "added", version: 1 }),
      ],
      [makeForward({ data_name: "old", renamed_to: "kept" })],
    );

    assertEquals(replaced, true);
    assertEquals(
      storedRows(store).map((r) =>
        `${r.model_id}/${r.data_name}@${r.version}:${r.is_latest}:${r.is_pending}`
      ),
      [
        "model-001/added@1:1:0",
        "model-001/kept@1:0:0",
        "model-001/kept@2:1:0",
        "model-001/kept@3:0:1",
        "model-002/other@1:1:0",
      ],
    );
    assertEquals(
      store.findRenameTarget("", "test-model", "model-001", "old"),
      "kept",
    );
    assertEquals(
      store.findRenameTarget("", "test-model", "model-001", "gone"),
      null,
    );
    assertEquals(
      store.findRenameTarget("", "test-model", "model-002", "o"),
      "p",
    );
    assertEquals(store.generation(), generation);
    assertEquals(store.isPopulated(), true);
  } finally {
    store.close();
  }
});

Deno.test("CatalogStore.replaceModelRows: writes nothing and answers false on a catalog that is not populated", () => {
  using tempDb = makeTempDb();
  const store = new CatalogStore(tempDb.path);
  try {
    store.upsertNewVersion(makeRow({ data_name: "kept", version: 1 }));

    const replaced = store.replaceModelRows(
      { namespace: "", typeNormalized: "test-model", modelId: "model-001" },
      [makeRow({ data_name: "added", version: 1 })],
      [],
    );

    assertEquals(replaced, false);
    assertEquals(storedRows(store).map((r) => r.data_name), ["kept"]);
  } finally {
    store.close();
  }
});

function publishedRef(store: CatalogStore, version: number) {
  const ref = store.listPublishedRows("").find((r) =>
    r.data_name === "my-data" && r.version === version
  );
  if (ref === undefined) throw new Error(`no published row v${version}`);
  return ref;
}

Deno.test("CatalogStore.removeVanishedRows: removes the selected rows still gone, recomputes the name's latest, and leaves pending rows, rename forwards, the generation and the populated flag alone", () => {
  using tempDb = makeTempDb();
  const store = new CatalogStore(tempDb.path);
  try {
    for (const version of [1, 2, 3]) {
      store.upsertNewVersion(makeRow({ version, id: `id-${version}` }));
    }
    store.upsert(makeRow({ version: 4, is_latest: 0, is_pending: 1 }));
    store.recordRename(makeForward({ data_name: "old", renamed_to: "x" }));
    store.markPopulated();
    const generation = store.generation();

    const removed = store.removeVanishedRows(
      [publishedRef(store, 2), publishedRef(store, 3)],
      () => true,
    );

    assertEquals(removed, 2);
    assertEquals(
      storedRows(store).map((r) =>
        `${r.version}:${r.is_latest}:${r.is_pending}`
      ),
      ["1:1:0", "4:0:1"],
    );
    assertEquals(
      store.findRenameTarget("", "test-model", "model-001", "old"),
      "x",
    );
    assertEquals(store.generation(), generation);
    assertEquals(store.isPopulated(), true);
  } finally {
    store.close();
  }
});

Deno.test("CatalogStore.removeVanishedRows: keeps a row written again under the same version since it was selected, and one its check no longer finds gone", () => {
  using tempDb = makeTempDb();
  const store = new CatalogStore(tempDb.path);
  try {
    for (const version of [1, 2]) {
      store.upsertNewVersion(makeRow({ version, id: `id-${version}` }));
    }
    const selected = [publishedRef(store, 1), publishedRef(store, 2)];
    // a save reused version 2 after selection: a new row under the same key
    store.upsertNewVersion(makeRow({ version: 2, id: "id-2-again" }));

    const removed = store.removeVanishedRows(
      selected,
      (row) => row.version !== 1,
    );

    assertEquals(removed, 0);
    assertEquals(
      storedRows(store).map((r) => `${r.version}:${r.id}`),
      ["1:id-1", "2:id-2-again"],
    );
  } finally {
    store.close();
  }
});

Deno.test("CatalogStore.removeVanishedAndUpsert: removes and writes in one transaction, flagging each touched name", () => {
  using tempDb = makeTempDb();
  const store = new CatalogStore(tempDb.path);
  try {
    for (const version of [1, 2, 3]) {
      store.upsertNewVersion(makeRow({ version, id: `old-${version}` }));
    }
    store.markPopulated();

    store.removeVanishedAndUpsert(
      [publishedRef(store, 2), publishedRef(store, 3)],
      () => true,
      [makeRow({ version: 1, id: "new-1", is_latest: 0 })],
    );

    assertEquals(
      storedRows(store).map((r) => `${r.version}:${r.id}:${r.is_latest}`),
      ["1:new-1:1"],
    );
    assertEquals(store.isPopulated(), true);
  } finally {
    store.close();
  }
});

function snapshotKeys(rows: Iterable<CatalogRow>): string[] {
  return [...rows].map((row) =>
    `${row.data_name}@${row.version}:${row.is_latest}`
  ).sort();
}

Deno.test("CatalogStore.openReadSnapshot: writes committed after it opens are unseen by its pages", () => {
  using tempDb = makeTempDb();
  const store = new CatalogStore(tempDb.path);
  try {
    for (let i = 0; i < ITERATE_PAGE_SIZE + 5; i++) {
      store.upsert(makeRow({ data_name: `item-${i}`, id: `id-${i}` }));
    }
    store.upsert(makeRow({ data_name: "flip", id: "flip-1" }));
    const before = snapshotKeys(store.iterate());

    const snapshot = store.openReadSnapshot();
    assert(snapshot);
    try {
      const rows = snapshot.iterate();
      const first = rows.next();
      assert(!first.done);
      store.upsertNewVersion(
        makeRow({ data_name: "flip", id: "flip-2", version: 2 }),
      );
      // replaced, so its rowid moves past the rows still to be read
      store.upsert(makeRow({ data_name: "item-0", id: "id-0", size: 9 }));
      store.removeVersion(
        "",
        "test-model",
        "model-001",
        `item-${ITERATE_PAGE_SIZE}`,
        1,
        computeLatestFlags,
      );
      assertEquals(snapshotKeys([first.value, ...rows]), before);
      assertEquals(
        snapshotKeys(snapshot.iterateFiltered("is_latest = ?", [1])),
        before.filter((key) => key.endsWith(":1")),
      );
    } finally {
      snapshot[Symbol.dispose]();
    }
    assert(snapshotKeys(store.iterate()).includes("flip@2:1"));
  } finally {
    store.close();
  }
});

Deno.test("CatalogStore.openReadSnapshot: a disposed snapshot's connection is pooled and reused", () => {
  using tempDb = makeTempDb();
  const store = new CatalogStore(tempDb.path);
  try {
    store.upsert(makeRow());
    const first = store.openReadSnapshot();
    assert(first);
    assertEquals(store.snapshotConnections, { open: 1, idle: 0 });
    first[Symbol.dispose]();
    first[Symbol.dispose]();
    assertEquals(store.snapshotConnections, { open: 0, idle: 1 });

    const second = store.openReadSnapshot();
    assert(second);
    assertEquals(store.snapshotConnections, { open: 1, idle: 0 });
    store.upsert(makeRow({ data_name: "later", id: "later" }));
    assertEquals([...second.iterate()].length, 1);
    second[Symbol.dispose]();
    using third = store.openReadSnapshot();
    // the pooled connection reads afresh, not the second snapshot's state
    assertEquals([...third!.iterate()].length, 2);
  } finally {
    store.close();
  }
});

Deno.test("CatalogStore.openReadSnapshot: past the open cap it returns undefined, and the idle pool is bounded", () => {
  using tempDb = makeTempDb();
  const store = new CatalogStore(tempDb.path);
  try {
    store.upsert(makeRow());
    const snapshots = Array.from(
      { length: MAX_OPEN_SNAPSHOTS },
      () => store.openReadSnapshot(),
    );
    assert(snapshots.every((snapshot) => snapshot !== undefined));
    assertEquals(store.openReadSnapshot(), undefined);
    for (const snapshot of snapshots) snapshot![Symbol.dispose]();
    assertEquals(store.snapshotConnections, {
      open: 0,
      idle: MAX_IDLE_SNAPSHOTS,
    });
    using again = store.openReadSnapshot();
    assert(again);
  } finally {
    store.close();
  }
});

Deno.test("CatalogStore.close: an open snapshot's next read throws CatalogSnapshotClosedError, and its dispose does not throw", () => {
  using tempDb = makeTempDb();
  const store = new CatalogStore(tempDb.path);
  try {
    for (let i = 0; i < 3; i++) {
      store.upsert(makeRow({ data_name: `item-${i}`, id: `id-${i}` }));
    }
    const idle = store.openReadSnapshot();
    idle![Symbol.dispose]();
    const snapshot = store.openReadSnapshot();
    assert(snapshot);
    const rows = snapshot.iterate();
    assert(!rows.next().done);
    store.close();
    assertEquals(store.snapshotConnections, { open: 0, idle: 0 });
    assertThrows(() => rows.next(), CatalogSnapshotClosedError);
    assertThrows(() => [...snapshot.iterate()], CatalogSnapshotClosedError);
    snapshot[Symbol.dispose]();
    assertEquals(store.openReadSnapshot(), undefined);
  } finally {
    store.close();
  }
});

// holds a read transaction from another thread, so a checkpoint that waited on
// it would wait out the reader's own release instead of returning partial
const PARKED_READER = `
import { DatabaseSync } from "node:sqlite";
self.onmessage = (event) => {
  const { path, wake } = event.data;
  const db = new DatabaseSync(path, { readOnly: true });
  db.exec("BEGIN");
  db.prepare("SELECT count(*) FROM catalog").get();
  self.postMessage("reading");
  Atomics.wait(new Int32Array(wake), 0, 0, 3000);
  db.exec("ROLLBACK");
  db.close();
  self.postMessage("released");
};
`;

Deno.test("CatalogStore.checkpoint: a reader on an older snapshot leaves it partial instead of waiting for the reader", async () => {
  using tempDb = makeTempDb();
  const store = new CatalogStore(tempDb.path);
  const url = URL.createObjectURL(
    new Blob([PARKED_READER], { type: "application/javascript" }),
  );
  const worker = new Worker(url, { type: "module" });
  const wake = new SharedArrayBuffer(4);
  try {
    store.upsert(makeRow({ data_name: "before", id: "before" }));
    store.checkpoint();
    const messages: string[] = [];
    let arrived = Promise.withResolvers<void>();
    worker.onmessage = (event) => {
      messages.push(event.data);
      arrived.resolve();
    };
    worker.postMessage({ path: tempDb.path, wake });
    await arrived.promise;
    assertEquals(messages, ["reading"]);

    arrived = Promise.withResolvers<void>();
    for (let i = 0; i < 20; i++) {
      store.upsert(makeRow({ data_name: `after-${i}`, id: `after-${i}` }));
    }
    const partial = store.checkpoint();
    Atomics.store(new Int32Array(wake), 0, 1);
    Atomics.notify(new Int32Array(wake), 0);
    assert(partial.walPagesTotal > 0);
    assertLess(partial.walPagesCheckpointed, partial.walPagesTotal);

    await arrived.promise;
    assertEquals(messages, ["reading", "released"]);
    assertEquals(store.checkpoint(), {
      walPagesTotal: 0,
      walPagesCheckpointed: 0,
    });
    assertEquals(store.count(), 21);
  } finally {
    Atomics.store(new Int32Array(wake), 0, 1);
    Atomics.notify(new Int32Array(wake), 0);
    worker.terminate();
    URL.revokeObjectURL(url);
    store.close();
  }
});

Deno.test("CatalogStore.vacuum: closes open snapshots before the swap, which still succeeds", () => {
  using tempDb = makeTempDb();
  const store = new CatalogStore(tempDb.path);
  try {
    for (let i = 0; i < 10; i++) {
      store.upsert(makeRow({ data_name: `item-${i}`, id: `id-${i}` }));
    }
    const pooled = store.openReadSnapshot();
    pooled![Symbol.dispose]();
    const snapshot = store.openReadSnapshot();
    assert(snapshot);
    const rows = snapshot.iterate();
    assert(!rows.next().done);

    assertEquals(store.vacuum(), true);
    assertEquals(store.snapshotConnections, { open: 0, idle: 0 });
    assertThrows(() => rows.next(), CatalogSnapshotClosedError);
    snapshot[Symbol.dispose]();
    assertEquals(store.count(), 10);
    using after = store.openReadSnapshot();
    assertEquals([...after!.iterate()].length, 10);
  } finally {
    store.close();
  }
});

Deno.test("CatalogStore.openReadSnapshot: an in-memory store has no snapshot", () => {
  const store = new CatalogStore(":memory:");
  try {
    store.upsert(makeRow());
    assertEquals(store.openReadSnapshot(), undefined);
  } finally {
    store.close();
  }
});

const SMALL_DRAIN = 64 * 1024;

function walSize(path: string): number {
  try {
    return Deno.statSync(`${path}-wal`).size;
  } catch {
    return 0;
  }
}

let grownRows = 0;
// grows the WAL by more than past bytes from where it stands
function growWal(store: CatalogStore, path: string, past: number): void {
  const start = walSize(path);
  while (walSize(path) <= start + past) {
    const n = grownRows++;
    store.upsert(
      makeRow({
        data_name: `grown-${n}`,
        id: `grown-${n}`,
        tags: "x".repeat(2000),
      }),
    );
  }
}

/** a promise's settlement after the microtasks queued behind it have run */
async function settledYet(promise: Promise<unknown>): Promise<boolean> {
  let settled = false;
  promise.then(() => settled = true, () => settled = true);
  for (let i = 0; i < 10; i++) await Promise.resolve();
  return settled;
}

Deno.test("CatalogStore.acquireReadSnapshot: past the drain threshold a new reader waits for the open snapshot, whose release truncates the WAL", async () => {
  using tempDb = makeTempDb();
  const store = new CatalogStore(tempDb.path, { walDrainBytes: SMALL_DRAIN });
  try {
    store.upsert(makeRow());
    const first = await store.acquireReadSnapshot();
    assert(first);
    growWal(store, tempDb.path, SMALL_DRAIN);
    const waiting = store.acquireReadSnapshot();
    assertEquals(await settledYet(waiting), false);

    first[Symbol.dispose]();
    const second = await waiting;
    assert(second);
    assertEquals(walSize(tempDb.path), 0);
    assertEquals([...second.iterate()].length, store.count());
    second[Symbol.dispose]();
  } finally {
    store.close();
  }
});

Deno.test("CatalogStore.acquireReadSnapshot: after a drain, growth below the threshold does not drain again", async () => {
  using tempDb = makeTempDb();
  const store = new CatalogStore(tempDb.path, { walDrainBytes: SMALL_DRAIN });
  try {
    const first = await store.acquireReadSnapshot();
    growWal(store, tempDb.path, SMALL_DRAIN);
    const waiting = store.acquireReadSnapshot();
    first![Symbol.dispose]();
    using _held = await waiting;
    store.upsert(makeRow({ data_name: "small", id: "small" }));
    const next = store.acquireReadSnapshot();
    assertEquals(await settledYet(next), true);
    (await next)![Symbol.dispose]();
  } finally {
    store.close();
  }
});

Deno.test("CatalogStore.acquireReadSnapshot: with no snapshot open a large WAL does not make a reader wait", async () => {
  using tempDb = makeTempDb();
  const store = new CatalogStore(tempDb.path, { walDrainBytes: SMALL_DRAIN });
  // another connection's reader keeps the WAL from restarting while it grows
  const other = new DatabaseSync(tempDb.path, { readOnly: true });
  try {
    other.exec("BEGIN");
    other.prepare("SELECT count(*) FROM catalog").get();
    growWal(store, tempDb.path, SMALL_DRAIN * 2);
    other.exec("ROLLBACK");
    const reader = store.acquireReadSnapshot();
    assertEquals(await settledYet(reader), true);
    (await reader)![Symbol.dispose]();
  } finally {
    other.close();
    store.close();
  }
});

Deno.test("CatalogStore.acquireReadSnapshot: a drain another connection keeps partial moves the baseline instead of draining again", async () => {
  using tempDb = makeTempDb();
  const store = new CatalogStore(tempDb.path, { walDrainBytes: SMALL_DRAIN });
  const other = new DatabaseSync(tempDb.path, { readOnly: true });
  try {
    store.upsert(makeRow());
    other.exec("BEGIN");
    other.prepare("SELECT count(*) FROM catalog").get();
    const first = await store.acquireReadSnapshot();
    growWal(store, tempDb.path, SMALL_DRAIN);
    const waiting = store.acquireReadSnapshot();
    assertEquals(await settledYet(waiting), false);
    first![Symbol.dispose]();
    using _held = await waiting;
    assert(walSize(tempDb.path) > SMALL_DRAIN, "the other reader kept it");

    const next = store.acquireReadSnapshot();
    assertEquals(await settledYet(next), true);
    (await next)![Symbol.dispose]();
  } finally {
    other.exec("ROLLBACK");
    other.close();
    store.close();
  }
});

Deno.test("CatalogStore.acquireReadSnapshot: close() releases readers waiting on a drain with no snapshot", async () => {
  using tempDb = makeTempDb();
  const store = new CatalogStore(tempDb.path, { walDrainBytes: SMALL_DRAIN });
  try {
    await store.acquireReadSnapshot();
    growWal(store, tempDb.path, SMALL_DRAIN);
    const waiting = store.acquireReadSnapshot();
    assertEquals(await settledYet(waiting), false);
    store.close();
    assertEquals(await waiting, undefined);
  } finally {
    store.close();
  }
});

Deno.test("CatalogStore.acquireReadSnapshot: vacuum() during a drain releases its readers onto the swapped file", async () => {
  using tempDb = makeTempDb();
  const store = new CatalogStore(tempDb.path, { walDrainBytes: SMALL_DRAIN });
  try {
    store.upsert(makeRow());
    await store.acquireReadSnapshot();
    growWal(store, tempDb.path, SMALL_DRAIN);
    const waiting = store.acquireReadSnapshot();
    assertEquals(await settledYet(waiting), false);
    assertEquals(store.vacuum(), true);
    using after = await waiting;
    assert(after);
    assertEquals([...after.iterate()].length, store.count());
  } finally {
    store.close();
  }
});

Deno.test("CatalogStore.acquireReadSnapshot: a truncation outside a drain lowers the baseline, so the next growth drains at the threshold again", async () => {
  using tempDb = makeTempDb();
  const store = new CatalogStore(tempDb.path, { walDrainBytes: SMALL_DRAIN });
  const other = new DatabaseSync(tempDb.path, { readOnly: true });
  try {
    store.upsert(makeRow());
    other.exec("BEGIN");
    other.prepare("SELECT count(*) FROM catalog").get();
    const first = await store.acquireReadSnapshot();
    growWal(store, tempDb.path, SMALL_DRAIN);
    const partial = store.acquireReadSnapshot();
    first![Symbol.dispose]();
    (await partial)![Symbol.dispose]();
    assert(walSize(tempDb.path) > SMALL_DRAIN, "the other reader kept it");

    other.exec("ROLLBACK");
    store.checkpoint();
    assertEquals(walSize(tempDb.path), 0);

    const held = await store.acquireReadSnapshot();
    growWal(store, tempDb.path, SMALL_DRAIN);
    const waiting = store.acquireReadSnapshot();
    assertEquals(await settledYet(waiting), false);
    held![Symbol.dispose]();
    (await waiting)![Symbol.dispose]();
  } finally {
    other.close();
    store.close();
  }
});

Deno.test("CatalogStore.acquireReadSnapshot: a WAL an earlier run left does not make the first overlap drain", async () => {
  using tempDb = makeTempDb();
  const earlier = new CatalogStore(tempDb.path);
  // another connection keeps the WAL file when the earlier store closes
  const other = new DatabaseSync(tempDb.path, { readOnly: true });
  try {
    earlier.upsert(makeRow());
    other.exec("BEGIN");
    other.prepare("SELECT count(*) FROM catalog").get();
    growWal(earlier, tempDb.path, SMALL_DRAIN * 2);
    other.exec("ROLLBACK");
  } finally {
    earlier.close();
  }
  const store = new CatalogStore(tempDb.path, { walDrainBytes: SMALL_DRAIN });
  try {
    assert(walSize(tempDb.path) > SMALL_DRAIN * 2, "the WAL file is left");
    using _held = await store.acquireReadSnapshot();
    store.upsert(makeRow({ data_name: "after", id: "after" }));
    const next = store.acquireReadSnapshot();
    assertEquals(await settledYet(next), true);
    (await next)![Symbol.dispose]();
  } finally {
    other.close();
    store.close();
  }
});

function rowNames(rows: Iterable<CatalogRow>): string[] {
  return [...rows].map((row) => row.data_name);
}

Deno.test("CatalogStore iterators: every row once, in rowid order, across pages and the gaps removals leave", () => {
  using tempDb = makeTempDb();
  const store = new CatalogStore(tempDb.path);
  try {
    const count = ITERATE_PAGE_SIZE * 2 + 37;
    for (let i = 0; i < count; i++) {
      store.upsert(
        makeRow({
          data_name: `item-${i}`,
          id: `id-${i}`,
          model_id: i % 3 === 0 ? "model-third" : "model-001",
        }),
      );
    }
    for (let i = 0; i < count; i += 7) {
      store.remove(
        "",
        "test-model",
        i % 3 === 0 ? "model-third" : "model-001",
        `item-${i}`,
      );
    }
    const expected = Array.from({ length: count }, (_, i) => i)
      .filter((i) => i % 7 !== 0)
      .map((i) => `item-${i}`);
    const thirds = expected.filter((name) => Number(name.slice(5)) % 3 === 0);

    assertEquals(rowNames(store.iterate()), expected);
    assertEquals(rowNames(store.iterateNamespace("")), expected);
    assertEquals(
      rowNames(store.iterateFiltered("model_id = ?", ["model-third"])),
      thirds,
    );
    assertEquals(
      Object.keys([...store.iterate()][0]).includes("__catalog_rowid"),
      false,
    );

    using snapshot = store.openReadSnapshot();
    assert(snapshot);
    assertEquals(rowNames(snapshot.iterate()), expected);
    assertEquals(
      rowNames(snapshot.iterateFiltered("model_id = ?", ["model-third"])),
      thirds,
    );
  } finally {
    store.close();
  }
});

Deno.test("CatalogStore.pendingRows: one behavior's pending rows, read through the partial pending index", () => {
  using tempDb = makeTempDb();
  const store = new CatalogStore(tempDb.path);
  try {
    for (let i = 0; i < 20; i++) {
      store.upsert(makeRow({ data_name: `settled-${i}`, id: `s-${i}` }));
    }
    store.upsert(
      makeRow({ data_name: "b", id: "p-b", is_pending: 1, pending_pid: 7 }),
    );
    store.upsert(
      makeRow({ data_name: "a", id: "p-a", is_pending: 1, pending_pid: 7 }),
    );
    store.upsert(
      makeRow({
        data_name: "other",
        id: "p-other",
        model_id: "model-002",
        is_pending: 1,
      }),
    );

    assertEquals(
      store.pendingRows("", "test-model", "model-001").map((row) =>
        row.data_name
      ),
      ["a", "b"],
    );
    // names the partial index on purpose: without it this read scans the whole
    // namespace once per behavior; a rename of the index updates this name
    const db = new DatabaseSync(tempDb.path, { readOnly: true });
    try {
      const plan = db.prepare(`EXPLAIN QUERY PLAN ${PENDING_ROWS_SQL}`).all(
        "",
        "test-model",
        "model-001",
      ) as { detail: string }[];
      assert(
        plan.some((step) => step.detail.includes("idx_catalog_pending")),
        JSON.stringify(plan),
      );
    } finally {
      db.close();
    }
  } finally {
    store.close();
  }
});

Deno.test(
  "CatalogStore: ownersByModelName finds a data name's owners under a behavior name, any version",
  () => {
    using tempDb = makeTempDb();
    const store = new CatalogStore(tempDb.path);
    store.upsert(
      makeRow({
        model_name: "build",
        model_id: "id-a",
        data_name: "result",
        version: 1,
        is_latest: 0,
      }),
    );
    store.upsert(
      makeRow({
        model_name: "renamed",
        model_id: "id-a",
        data_name: "result",
        version: 2,
      }),
    );
    store.upsert(
      makeRow({ model_name: "build", model_id: "id-b", data_name: "result" }),
    );
    store.upsert(
      makeRow({ model_name: "build", model_id: "id-c", data_name: "log" }),
    );
    store.upsert(
      makeRow({
        model_name: "build",
        model_id: "id-d",
        data_name: "result",
        namespace: "peer",
      }),
    );
    store.upsert(
      makeRow({ model_name: "other", model_id: "id-e", data_name: "result" }),
    );

    assertEquals(store.ownersByModelName("build", "result", ""), [
      { type_normalized: "test-model", model_id: "id-a" },
      { type_normalized: "test-model", model_id: "id-b" },
    ]);
    assertEquals(store.ownersByModelName("build", "missing", ""), []);
    assertEquals(
      store.ownersByModelName("build", "result", "peer").map((o) => o.model_id),
      ["id-d"],
    );

    store.close();
  },
);

Deno.test(
  "CatalogStore: ownersByModelName searches by behavior and data name, never scanning a namespace",
  () => {
    using tempDb = makeTempDb();
    const store = new CatalogStore(tempDb.path);
    try {
      const db = (store as unknown as { db: DatabaseSync }).db;
      const plan = (db.prepare(`EXPLAIN QUERY PLAN ${OWNERS_BY_MODEL_NAME_SQL}`)
        .all("build", "result", "") as { detail: string }[])
        .map((row) => row.detail).join(" | ");
      assertStringIncludes(
        plan,
        "idx_catalog_latest_lookup (model_name=? AND data_name=?)",
      );
    } finally {
      store.close();
    }
  },
);

function keysetPagePlan(store: CatalogStore, where: string): string {
  const db = (store as unknown as { db: DatabaseSync }).db;
  const prepare = db.prepare.bind(db);
  let pageSql = "";
  db.prepare = (sql: string) => {
    pageSql = sql;
    return prepare(sql);
  };
  try {
    const params = Array((where.match(/\?/g) ?? []).length).fill("x");
    [...store.iterateFiltered(where, params)];
  } finally {
    db.prepare = prepare;
  }
  const params = Array((pageSql.match(/\?/g) ?? []).length).fill("x");
  return (prepare(`EXPLAIN QUERY PLAN ${pageSql}`).all(...params) as {
    detail: string;
  }[]).map((row) => row.detail).join(" | ");
}

Deno.test("CatalogStore: a read by model identity pages through idx_catalog_model_id in rowid order, never walking the catalog", () => {
  using tempDb = makeTempDb();
  const store = new CatalogStore(tempDb.path);
  try {
    for (
      const where of [
        "is_latest = ? AND type_normalized = ? AND model_id = ?",
        "is_step_latest = ? AND type_normalized = ? AND model_id = ?",
        "type_normalized = ? AND model_id = ?",
        "type_normalized = ? AND model_id = ? AND data_name = ? AND version = ?",
        "is_latest = ? AND model_id = ?",
        `${SPEC_LATEST_ROWS} AND +spec_name = ? AND type_normalized = ? AND model_id = ?`,
        `${SPEC_STEP_LATEST_ROWS} AND +spec_name = ? AND type_normalized = ? AND model_id = ?`,
        "+namespace = ? AND type_normalized = ? AND model_id = ? AND data_name = ? AND version > ? AND is_pending = 0",
      ]
    ) {
      const plan = keysetPagePlan(store, where);
      assertStringIncludes(
        plan,
        "SEARCH catalog USING INDEX idx_catalog_model_id (model_id=? AND rowid>?)",
        where,
      );
      assertEquals(plan.includes("TEMP B-TREE"), false, plan);
    }
  } finally {
    store.close();
  }
});

Deno.test("CatalogStore: a read by behavior name and +spec_name searches the behavior name index, not the spec name index", () => {
  using tempDb = makeTempDb();
  const store = new CatalogStore(tempDb.path);
  try {
    const plan = keysetPagePlan(
      store,
      `${SPEC_LATEST_ROWS} AND model_name = ? AND +spec_name = ?`,
    );
    assertStringIncludes(
      plan,
      "SEARCH catalog USING INDEX idx_catalog_model_name (model_name=? AND rowid>?)",
    );
  } finally {
    store.close();
  }
});

Deno.test("CatalogStore: a read by model type alone keeps the rowid scan, so no page re-sorts the type's rows", () => {
  using tempDb = makeTempDb();
  const store = new CatalogStore(tempDb.path);
  try {
    for (
      const where of [
        "is_latest = ? AND type_normalized = ?",
        "is_step_latest = ? AND type_normalized = ?",
        "type_normalized = ? AND data_name = ?",
      ]
    ) {
      const plan = keysetPagePlan(store, where);
      assertStringIncludes(
        plan,
        "SEARCH catalog USING INTEGER PRIMARY KEY (rowid>?)",
        where,
      );
    }
  } finally {
    store.close();
  }
});

Deno.test("CatalogStore: a catalog written before idx_catalog_model_id gains it on open, keeping its rows", () => {
  using tempDb = makeTempDb();
  const store = new CatalogStore(tempDb.path);
  store.upsert(makeRow());
  store.close();
  const db = new DatabaseSync(tempDb.path);
  db.exec("DROP INDEX idx_catalog_model_id");
  db.close();

  const reopened = new CatalogStore(tempDb.path);
  try {
    assertEquals(reopened.count(), 1);
    const raw = (reopened as unknown as { db: DatabaseSync }).db;
    const index = raw.prepare(
      "SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'idx_catalog_model_id'",
    ).get() as { sql: string } | undefined;
    assertStringIncludes(index?.sql ?? "", "ON catalog(model_id)");
  } finally {
    reopened.close();
  }
});

function hasModelIdIndex(path: string): boolean {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    return db.prepare(
      "SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'idx_catalog_model_id'",
    ).get() !== undefined;
  } finally {
    db.close();
  }
}

function catalogWithoutModelIdIndex(path: string): void {
  const store = new CatalogStore(path);
  store.upsert(makeRow());
  store.close();
  const db = new DatabaseSync(path);
  db.exec("DROP INDEX idx_catalog_model_id");
  db.close();
}

Deno.test({
  name:
    "CatalogStore: a read-only catalog without idx_catalog_model_id still opens and reads",
  // Windows has no file modes; root writes any file whatever its mode.
  ignore: Deno.build.os === "windows" || Deno.uid() === 0,
  fn: () => {
    using tempDb = makeTempDb();
    catalogWithoutModelIdIndex(tempDb.path);
    Deno.chmodSync(tempDb.path, 0o444);
    try {
      const store = new CatalogStore(tempDb.path);
      try {
        assertEquals(store.count(), 1);
      } finally {
        store.close();
      }
      assertEquals(hasModelIdIndex(tempDb.path), false);
    } finally {
      Deno.chmodSync(tempDb.path, 0o644);
    }
  },
});

Deno.test("CatalogStore: a catalog whose write lock is held opens without idx_catalog_model_id, and the next open builds it", () => {
  using tempDb = makeTempDb();
  catalogWithoutModelIdIndex(tempDb.path);
  const writer = new DatabaseSync(tempDb.path);
  writer.exec("BEGIN IMMEDIATE");
  try {
    const store = new CatalogStore(tempDb.path);
    try {
      assertEquals(store.count(), 1);
    } finally {
      store.close();
    }
  } finally {
    writer.exec("ROLLBACK");
    writer.close();
  }
  assertEquals(hasModelIdIndex(tempDb.path), false);

  new CatalogStore(tempDb.path).close();
  assertEquals(hasModelIdIndex(tempDb.path), true);
});

Deno.test("CatalogStore.hasSettledVersion: true only for a settled row of that version (swamp-club#6027)", () => {
  using tempDb = makeTempDb();
  const store = new CatalogStore(tempDb.path);
  store.upsert(makeRow({ version: 1 }));
  store.upsert(
    makeRow({ version: 2, id: "data-uuid-002", is_latest: 0, is_pending: 1 }),
  );
  const settled = (version: number) =>
    store.hasSettledVersion("", "test-model", "model-001", "my-data", version);
  assertEquals([settled(1), settled(2), settled(3)], [true, false, false]);
  store.close();
});

Deno.test("CatalogStore: reads that answer a user leave out the data of a refused create, those that keep the catalog do not, and it is back once the refusal is gone (swamp-club#6615)", async () => {
  const repoDir = await Deno.makeTempDir({ prefix: "swamp-catalog-refused-" });
  const store = new CatalogStore(join(repoDir, "_catalog.db"), { repoDir });
  try {
    const refused = "46407732-d828-4573-a35b-d95c86faa7ef";
    // the refused one is written last, so a read that takes the newest meets it
    store.upsert(makeRow({ model_id: "kept", data_type: "kept" }));
    store.upsert(makeRow({ model_id: refused, data_type: "refused" }));
    const reads = async (): Promise<Record<string, string[]>> => {
      const name = "test-model-name";
      const order = { direction: "desc", tagKey: null } as const;
      const ids = (rows: Iterable<{ model_id: string }>) =>
        [...rows].map((row) => row.model_id).sort();
      using snapshot = await store.acquireReadSnapshot();
      const sorted = (source: CatalogStore | NonNullable<typeof snapshot>) =>
        ids([...source.iterateSorted("", [], order)].map(({ row }) => row));
      return {
        iterate: ids(store.iterate()),
        filtered: ids(store.iterateFiltered("version = ?", [1])),
        sorted: sorted(store),
        snapshotIterate: ids(snapshot!.iterate()),
        snapshotFiltered: ids(snapshot!.iterateFiltered("version = ?", [1])),
        snapshotSorted: sorted(snapshot!),
        owners: ids(store.recordedOwners(name, "")),
        ownersById: ids(store.recordedOwners(refused, "")),
        byModelName: ids(store.ownersByModelName(name, "my-data", "")),
        bySpec: ids(store.findLatestRowsBySpecName(name, "result")),
        bySpecInNamespace: ids(
          store.findLatestRowsBySpecName(name, "result", ""),
        ),
        latest: [store.findLatestRow(name, "my-data")?.model_id ?? "none"],
        distinct: store.distinctValues("data_type"),
      };
    };
    const maintained = () =>
      [...store.iterateNamespace("")].map((row) => row.model_id).sort();
    const before = await reads();
    assertEquals(before.latest, [refused]);
    assertEquals(before.iterate, [refused, "kept"]);

    const ids = new Set([refused]);
    setRefusedDefinitions(repoDir, "", { ids, withoutData: ids });
    const hidden = await reads();
    for (const [read, answer] of Object.entries(hidden)) {
      assertEquals(answer, read === "ownersById" ? [] : ["kept"], read);
    }
    assertEquals(maintained(), [refused, "kept"]);

    // its data landed, so it is everyone's: only its definition is refused
    setRefusedDefinitions(repoDir, "", { ids, withoutData: new Set() });
    assertEquals(await reads(), before);
  } finally {
    setRefusedDefinitions(repoDir, "", {
      ids: new Set(),
      withoutData: new Set(),
    });
    store.close();
    await Deno.remove(repoDir, { recursive: true }).catch(() => {});
  }
});

Deno.test("CatalogStore: data of a refused create is left out in its own namespace only (swamp-club#6615)", async () => {
  const repoDir = await Deno.makeTempDir();
  const store = new CatalogStore(join(repoDir, "catalog.db"), { repoDir });
  const none = { ids: new Set<string>(), withoutData: new Set<string>() };
  try {
    for (const namespace of ["infra", "apps"]) {
      store.upsert(
        makeRow({ namespace, model_id: "same", data_type: namespace }),
      );
    }
    const ids = new Set(["same"]);
    setRefusedDefinitions(repoDir, "infra", { ids, withoutData: ids });
    setRefusedDefinitions(repoDir, "apps", none);
    const name = "test-model-name";
    assertEquals([...store.iterate()].map((row) => row.namespace), ["apps"]);
    assertEquals(store.distinctValues("data_type"), ["apps"]);
    assertEquals(store.findLatestRow(name, "my-data", "infra"), null);
    assertEquals(
      store.findLatestRow(name, "my-data", "apps")?.namespace,
      "apps",
    );
    assertEquals(store.recordedOwners(name, "infra"), []);
    assertEquals(store.recordedOwners(name, "apps").length, 1);
    assertEquals(store.ownersByModelName(name, "my-data", "infra"), []);
    assertEquals(store.ownersByModelName(name, "my-data", "apps").length, 1);
  } finally {
    setRefusedDefinitions(repoDir, "infra", none);
    store.close();
    await Deno.remove(repoDir, { recursive: true }).catch(() => {});
  }
});

Deno.test("useCacheDirectory: another cache empties the catalog's claim to be complete, the same one keeps it", () => {
  using tmp = makeTempDb();
  const store = new CatalogStore(tmp.path);
  try {
    store.markPopulated();
    store.useCacheDirectory("/cache/one", false);
    assertEquals(store.isPopulated(), true);
    store.useCacheDirectory("/cache/one", false);
    assertEquals(store.isPopulated(), true);
    store.useCacheDirectory("/cache/two", false);
    assertEquals([store.isPopulated(), store.wasPopulated()], [false, false]);
  } finally {
    store.close();
  }
});

Deno.test("useCacheDirectory: a catalog from before the record is emptied only when told its cache moved", () => {
  using tmp = makeTempDb();
  const store = new CatalogStore(tmp.path);
  try {
    store.markPopulated();
    store.useCacheDirectory("/cache/two", true);
    assertEquals(store.isPopulated(), false);
  } finally {
    store.close();
  }
});
