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

// Times removing versions one at a time from names holding many, as a
// catch-up's or a reproject's remove-version actions do, and prints the query
// plan of each read the flag recompute makes.

import { join } from "@std/path";
import type { DatabaseSync } from "node:sqlite";
import { computeLatestFlags } from "../src/domain/data/data_query_service.ts";
import {
  type CatalogRow,
  CatalogStore,
} from "../src/infrastructure/persistence/catalog_store.ts";

const NAMES = Number(Deno.args[0] ?? "20");
const VERSIONS = Number(Deno.args[1] ?? "420");
const REMOVED = Number(Deno.args[2] ?? "400");
const STEPS = ["", "a", "b"];

function row(name: string, version: number): CatalogRow {
  const step = STEPS[version % STEPS.length];
  return {
    namespace: "",
    type_normalized: "bench-model",
    model_id: "model-001",
    data_name: name,
    id: `id-${name}-${version}`,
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
    owner_type: step === "" ? "model-method" : "workflow-step",
    owner_ref: "",
    workflow_run_id: "",
    workflow_name: "",
    job_name: "",
    step_name: step,
    source: "",
    streaming: 0,
    size: 1,
    created_at: "2026-01-01T00:00:00.000Z",
    tags: "{}",
    is_pending: 0,
    pending_pid: 0,
    pending_host: "",
  };
}

const dir = await Deno.makeTempDir({ prefix: "bench-catalog-removal-" });
try {
  const store = new CatalogStore(join(dir, "catalog.db"));
  try {
    for (let n = 0; n < NAMES; n++) {
      for (let v = 1; v <= VERSIONS; v++) {
        store.upsertNewVersion(row(`name-${n}`, v));
      }
    }
    const db = (store as unknown as { db: DatabaseSync }).db;
    for (
      const sql of [
        "SELECT version FROM catalog WHERE namespace = '' AND type_normalized = 'bench-model' AND model_id = 'model-001' AND data_name = 'name-0' AND is_pending = 0 ORDER BY version DESC LIMIT 1",
        "SELECT step_name FROM catalog WHERE namespace = '' AND type_normalized = 'bench-model' AND model_id = 'model-001' AND data_name = 'name-0' AND step_name > '' ORDER BY step_name LIMIT 1",
        "SELECT rowid FROM catalog WHERE namespace = '' AND type_normalized = 'bench-model' AND model_id = 'model-001' AND data_name = 'name-0' AND is_pending = 0 AND is_step_latest > 0",
      ]
    ) {
      const plan = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all()
        .map((step) => (step as { detail: string }).detail).join("; ");
      console.log(`PLAN ${plan}`);
    }
    const started = performance.now();
    // in one transaction per 500 removals, as a catch-up page applies them
    let pending: [number, number][] = [];
    const flush = () => {
      const batch = pending;
      pending = [];
      store.applyInTransaction((writer) => {
        for (const [n, v] of batch) {
          writer.removeVersion(
            "",
            "bench-model",
            "model-001",
            `name-${n}`,
            v,
            computeLatestFlags,
          );
        }
      });
    };
    for (let v = 1; v <= REMOVED; v++) {
      for (let n = 0; n < NAMES; n++) {
        pending.push([n, v]);
        if (pending.length >= 500) flush();
      }
    }
    if (pending.length > 0) flush();
    const ms = performance.now() - started;
    console.log(
      `REMOVALS names=${NAMES} versions=${VERSIONS} removed=${
        NAMES * REMOVED
      } total_ms=${ms.toFixed(0)} per_removal_ms=${
        (ms / (NAMES * REMOVED)).toFixed(3)
      }`,
    );
  } finally {
    store.close();
  }
} finally {
  await Deno.remove(dir, { recursive: true });
}
