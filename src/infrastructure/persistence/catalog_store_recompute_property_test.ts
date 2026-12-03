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

/**
 * differential test: the SQL latest-flag recompute must match a JS oracle
 * (computeLatestFlags over paged rows) after every random add, pending write,
 * settle and removal across two groups
 */

import { assertEquals } from "@std/assert";
import { join } from "@std/path";
import type { DatabaseSync } from "node:sqlite";
import fc from "fast-check";
import { computeLatestFlags } from "../../domain/data/data_query_service.ts";
import {
  type CatalogRow,
  CatalogStore,
  STEP_SEEK_LIMIT,
} from "./catalog_store.ts";

const GROUPS = ["one", "two"] as const;
const STEPS = ["", "a", "b"] as const;

function rowOf(
  dataName: string,
  version: number,
  stepName: string,
  pending: boolean,
): CatalogRow {
  return {
    namespace: "",
    type_normalized: "test-model",
    model_id: "model-001",
    data_name: dataName,
    id: `id-${dataName}-${version}`,
    version,
    is_latest: 0,
    is_step_latest: 0,
    model_name: "m",
    spec_name: "result",
    data_type: "resource",
    content_type: "application/json",
    lifetime: "infinite",
    garbage_collection: "10",
    lifecycle: "active",
    owner_type: stepName === "" ? "model-method" : "workflow-step",
    owner_ref: "",
    workflow_run_id: "",
    workflow_name: "",
    job_name: "",
    step_name: stepName,
    source: "",
    streaming: 0,
    size: 1,
    created_at: "2026-01-01T00:00:00.000Z",
    tags: "{}",
    is_pending: pending ? 1 : 0,
    pending_pid: pending ? 42 : 0,
    pending_host: pending ? "h" : "",
  };
}

type Step =
  | { kind: "add"; group: number; version: number; step: number }
  | { kind: "pending"; group: number; version: number; step: number }
  | { kind: "settle"; group: number; version: number; keep: boolean }
  | { kind: "remove"; group: number; versions: number[] };

const arbGroup = fc.integer({ min: 0, max: GROUPS.length - 1 });
const arbVersion = fc.integer({ min: 1, max: 8 });
const arbStep: fc.Arbitrary<Step> = fc.oneof(
  {
    weight: 4,
    arbitrary: fc.record({
      kind: fc.constant("add" as const),
      group: arbGroup,
      version: arbVersion,
      step: fc.integer({ min: 0, max: STEPS.length - 1 }),
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      kind: fc.constant("pending" as const),
      group: arbGroup,
      version: arbVersion,
      step: fc.integer({ min: 0, max: STEPS.length - 1 }),
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      kind: fc.constant("settle" as const),
      group: arbGroup,
      version: arbVersion,
      keep: fc.boolean(),
    }),
  },
  {
    weight: 3,
    arbitrary: fc.record({
      kind: fc.constant("remove" as const),
      group: arbGroup,
      versions: fc.uniqueArray(arbVersion, { minLength: 1, maxLength: 3 }),
    }),
  },
);

function oracleRemoveVersions(
  store: CatalogStore,
  dataName: string,
  versions: readonly number[],
): void {
  const db = (store as unknown as { db: DatabaseSync }).db;
  db.exec("BEGIN IMMEDIATE");
  try {
    const remove = db.prepare(
      `DELETE FROM catalog
       WHERE namespace = ? AND type_normalized = ? AND model_id = ? AND data_name = ? AND version = ?`,
    );
    for (const version of versions) {
      remove.run("", "test-model", "model-001", dataName, version);
    }
    const rows = [
      ...store.iterateFiltered(
        "namespace = ? AND type_normalized = ? AND model_id = ? AND data_name = ? AND is_pending = 0",
        ["", "test-model", "model-001", dataName],
      ),
    ];
    const before = new Map(
      rows.map((r) => [r, `${r.is_latest}:${r.is_step_latest}`]),
    );
    computeLatestFlags(rows);
    const update = db.prepare(
      `UPDATE catalog SET is_latest = ?, is_step_latest = ?
       WHERE namespace = ? AND type_normalized = ? AND model_id = ?
         AND data_name = ? AND version = ?`,
    );
    for (const row of rows) {
      if (before.get(row) === `${row.is_latest}:${row.is_step_latest}`) {
        continue;
      }
      update.run(
        row.is_latest,
        row.is_step_latest,
        row.namespace,
        row.type_normalized,
        row.model_id,
        row.data_name,
        row.version,
      );
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

function apply(store: CatalogStore, step: Step, oracle: boolean): void {
  const dataName = GROUPS[step.group];
  switch (step.kind) {
    case "add":
      store.upsertNewVersion(
        rowOf(dataName, step.version, STEPS[step.step], false),
      );
      return;
    case "pending":
      store.upsert(rowOf(dataName, step.version, STEPS[step.step], true));
      return;
    case "settle":
      store.settlePending(
        "",
        "test-model",
        "model-001",
        dataName,
        step.version,
        step.keep,
      );
      return;
    case "remove":
      if (oracle) oracleRemoveVersions(store, dataName, step.versions);
      else {
        store.bulkRemoveVersions(
          "",
          "test-model",
          "model-001",
          dataName,
          step.versions,
          computeLatestFlags,
        );
      }
  }
}

function flagsOf(store: CatalogStore): unknown[] {
  return [...store.iterate()]
    .map((r) => [
      r.data_name,
      r.version,
      r.step_name,
      r.is_pending,
      r.is_latest,
      r.is_step_latest,
    ])
    .sort((a, b) => JSON.stringify(a) < JSON.stringify(b) ? -1 : 1);
}

Deno.test("CatalogStore.recomputeGroupFlags: the SQL recompute sets the flags the JavaScript one did, over random adds, pending writes and removals (swamp-club#3803)", () => {
  const dir = Deno.makeTempDirSync({ prefix: "swamp-catalog-recompute-" });
  const coverage = { removals: 0, steps: 0, pending: 0 };
  try {
    let run = 0;
    fc.assert(
      fc.property(
        fc.array(arbStep, { minLength: 1, maxLength: 30 }),
        (steps) => {
          run++;
          const sql = new CatalogStore(join(dir, `sql-${run}.db`));
          const js = new CatalogStore(join(dir, `js-${run}.db`));
          try {
            for (const step of steps) {
              apply(sql, step, false);
              apply(js, step, true);
              assertEquals(flagsOf(sql), flagsOf(js));
              if (step.kind === "remove") coverage.removals++;
              if (step.kind === "pending") coverage.pending++;
              if (step.kind === "add" && step.step > 0) coverage.steps++;
            }
          } finally {
            sql.close();
            js.close();
          }
        },
      ),
      { numRuns: 300 },
    );
  } finally {
    Deno.removeSync(dir, { recursive: true });
  }
  console.error(`recompute property coverage: ${JSON.stringify(coverage)}`);
});

// reference implementation: reads every version of the name
const OLD_GROUP =
  "g.namespace = ? AND g.type_normalized = ? AND g.model_id = ? AND g.data_name = ? AND g.is_pending = 0";
const OLD_RECOMPUTE_SQL = `
  WITH top AS (
    SELECT
      (SELECT MAX(version) FROM catalog g WHERE ${OLD_GROUP}) AS overall,
      (SELECT MAX(version) FROM catalog g WHERE ${OLD_GROUP} AND g.step_name = '') AS method
  ),
  flags AS (
    SELECT c.rowid AS id,
      CASE WHEN c.version = top.overall THEN 1 ELSE 0 END AS latest,
      CASE
        WHEN c.step_name = '' THEN CASE WHEN c.version = top.overall THEN 1 ELSE 0 END
        WHEN top.method IS NOT NULL AND c.version < top.method THEN 0
        WHEN c.version = (
          SELECT MAX(s.version) FROM catalog s
          WHERE s.namespace = c.namespace AND s.type_normalized = c.type_normalized
            AND s.model_id = c.model_id AND s.data_name = c.data_name
            AND s.step_name = c.step_name AND s.is_pending = 0
        ) THEN 1
        ELSE 0
      END AS step
    FROM catalog c, top WHERE ${OLD_GROUP.replaceAll("g.", "c.")}
  )
  UPDATE catalog SET is_latest = flags.latest, is_step_latest = flags.step
  FROM flags
  WHERE catalog.rowid = flags.id
    AND (catalog.is_latest IS NOT flags.latest OR catalog.is_step_latest IS NOT flags.step)
`;

const FLAG_VALUES = [0, 1, 2, -1, "x", ""] as const;

// enough step names for a name to sit on either side of the seek limit
const WIDE_STEPS = [
  "",
  ...Array.from({ length: STEP_SEEK_LIMIT * 3 }, (_, i) => `s${i}`),
];

interface Seeded {
  readonly name: number;
  readonly version: number;
  readonly step: number;
  readonly pending: boolean;
  readonly latest: number;
  readonly stepLatest: number;
}

const arbSeeded: fc.Arbitrary<Seeded> = fc.record({
  name: fc.integer({ min: 0, max: GROUPS.length - 1 }),
  version: fc.integer({ min: 1, max: STEP_SEEK_LIMIT * 4 }),
  step: fc.integer({ min: 0, max: WIDE_STEPS.length - 1 }),
  pending: fc.boolean(),
  latest: fc.integer({ min: 0, max: FLAG_VALUES.length - 1 }),
  stepLatest: fc.integer({ min: 0, max: FLAG_VALUES.length - 1 }),
});

function dbOf(store: CatalogStore): DatabaseSync {
  return (store as unknown as { db: DatabaseSync }).db;
}

// seeded through SQL so a flag can be anything a pulled export can store
function seed(store: CatalogStore, rows: readonly Seeded[]): void {
  const db = dbOf(store);
  const columns = Object.keys(rowOf("one", 1, "", false));
  const insert = db.prepare(
    `INSERT OR REPLACE INTO catalog (${columns.join(", ")}) VALUES (${
      columns.map(() => "?").join(", ")
    })`,
  );
  for (const row of rows) {
    const values = {
      ...rowOf(
        GROUPS[row.name],
        row.version,
        WIDE_STEPS[row.step],
        row.pending,
      ),
      is_latest: FLAG_VALUES[row.latest],
      is_step_latest: FLAG_VALUES[row.stepLatest],
    } as Record<string, string | number>;
    insert.run(...columns.map((column) => values[column]));
  }
  db.exec("DELETE FROM catalog_dirty");
}

function snapshot(store: CatalogStore): unknown {
  const db = dbOf(store);
  return {
    rows: db.prepare(
      "SELECT data_name, version, step_name, is_pending, is_latest, is_step_latest FROM catalog ORDER BY data_name, version",
    ).all(),
    dirty: db.prepare(
      "SELECT namespace, type_normalized, model_id, data_name FROM catalog_dirty ORDER BY data_name",
    ).all(),
  };
}

function recomputeOn(
  store: CatalogStore,
  how: "old" | "new",
  name: string,
  suppressed: boolean,
): void {
  const db = dbOf(store);
  if (suppressed) {
    db.exec(
      "INSERT OR REPLACE INTO catalog_meta (key, value) VALUES ('dirty_suppressed', '1')",
    );
  }
  const group = ["", "test-model", "model-001", name];
  if (how === "old") {
    db.prepare(OLD_RECOMPUTE_SQL).run(...group, ...group, ...group);
  } else {
    (store as unknown as {
      recomputeGroupFlags(
        namespace: string,
        type: string,
        modelId: string,
        dataName: string,
        computeFlags: (rows: CatalogRow[]) => void,
      ): void;
    }).recomputeGroupFlags(
      "",
      "test-model",
      "model-001",
      name,
      computeLatestFlags,
    );
  }
  if (suppressed) {
    db.exec("DELETE FROM catalog_meta WHERE key = 'dirty_suppressed'");
  }
}

Deno.test("CatalogStore.recomputeGroupFlags: leaves every row and every dirty mark as the full-table recompute did, from any stored flags (swamp-club#5359)", () => {
  const dir = Deno.makeTempDirSync({ prefix: "swamp-catalog-recompute-" });
  const coverage = {
    changed: 0,
    unchanged: 0,
    odd: 0,
    pendingOnly: 0,
    wholeName: 0,
  };
  try {
    let run = 0;
    fc.assert(
      fc.property(
        fc.oneof(
          fc.array(arbSeeded, { maxLength: 24 }),
          fc.array(arbSeeded, { minLength: 30, maxLength: 90 }),
        ),
        fc.integer({ min: 0, max: GROUPS.length }),
        fc.boolean(),
        (rows, target, suppressed) => {
          run++;
          // the extra index names a data name that holds no rows at all
          const name = target < GROUPS.length ? GROUPS[target] : "absent";
          const old = new CatalogStore(join(dir, `old-${run}.db`));
          const now = new CatalogStore(join(dir, `new-${run}.db`));
          try {
            old.ensureDirtyTracking(1);
            now.ensureDirtyTracking(1);
            seed(old, rows);
            seed(now, rows);
            const before = JSON.stringify(snapshot(old));
            recomputeOn(old, "old", name, suppressed);
            recomputeOn(now, "new", name, suppressed);
            assertEquals(snapshot(now), snapshot(old));
            if (JSON.stringify(snapshot(old)) === before) {
              coverage.unchanged++;
            } else coverage.changed++;
            if (rows.some((r) => r.latest > 1 || r.stepLatest > 1)) {
              coverage.odd++;
            }
            const mine = rows.filter((r) => GROUPS[r.name] === name);
            const named = new Set(
              mine.filter((r) => r.step > 0).map((r) => r.step),
            );
            if (named.size > STEP_SEEK_LIMIT) coverage.wholeName++;
            if (mine.length > 0 && mine.every((r) => r.pending)) {
              coverage.pendingOnly++;
            }
          } finally {
            old.close();
            now.close();
          }
        },
      ),
      { numRuns: 1000 },
    );
  } finally {
    Deno.removeSync(dir, { recursive: true });
  }
  console.error(`recompute equivalence coverage: ${JSON.stringify(coverage)}`);
});

Deno.test("CatalogStore.recomputeGroupFlags: seeks up to the step limit and reads the whole name past it (swamp-club#5359)", () => {
  const dir = Deno.makeTempDirSync({ prefix: "swamp-catalog-recompute-" });
  try {
    for (const steps of [STEP_SEEK_LIMIT, STEP_SEEK_LIMIT + 1]) {
      const store = new CatalogStore(join(dir, `limit-${steps}.db`));
      try {
        store.ensureDirtyTracking(1);
        seed(
          store,
          Array.from({ length: steps }, (_, i) => ({
            name: 0,
            version: i + 1,
            step: i + 1,
            pending: false,
            latest: 0,
            stepLatest: 0,
          })),
        );
        const path = (store as unknown as {
          recomputeGroupFlags(
            namespace: string,
            type: string,
            modelId: string,
            dataName: string,
            computeFlags: (rows: CatalogRow[]) => void,
          ): string;
        }).recomputeGroupFlags(
          "",
          "test-model",
          "model-001",
          GROUPS[0],
          computeLatestFlags,
        );
        assertEquals(
          path,
          steps > STEP_SEEK_LIMIT ? "whole-name" : "seeks",
          `${steps} step names`,
        );
      } finally {
        store.close();
      }
    }
  } finally {
    Deno.removeSync(dir, { recursive: true });
  }
});
