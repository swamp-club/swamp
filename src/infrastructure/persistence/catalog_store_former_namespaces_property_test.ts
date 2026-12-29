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
import fc from "fast-check";
import { type CatalogRow, CatalogStore } from "./catalog_store.ts";

const NAMESPACES = ["", "infra", "security", "team"] as const;

const arbRow = fc.record({
  namespace: fc.constantFrom(...NAMESPACES),
  version: fc.integer({ min: 1, max: 4 }),
  pending: fc.boolean(),
});

type Row = typeof arbRow extends fc.Arbitrary<infer T> ? T : never;

function catalogRow({ namespace, version, pending }: Row): CatalogRow {
  return {
    namespace,
    type_normalized: "test-model",
    model_id: "model-001",
    data_name: "name",
    id: `id-${version}`,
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
    owner_type: "model-method",
    owner_ref: "",
    workflow_run_id: "",
    workflow_name: "",
    job_name: "",
    step_name: "",
    source: "",
    streaming: 0,
    size: 1,
    created_at: "2026-01-01T00:00:00.000Z",
    tags: "{}",
    is_pending: pending ? 1 : 0,
    pending_pid: pending ? 1 : 0,
  };
}

function keysOf(store: CatalogStore): string[] {
  return [...store.iterate()]
    .map((r) => `${r.namespace}/${r.version}/${r.is_pending === 1}`)
    .sort();
}

function tempDir(): Disposable & { path: string } {
  const path = Deno.makeTempDirSync({ prefix: "swamp-catalog-former-" });
  return {
    path,
    [Symbol.dispose]() {
      try {
        Deno.removeSync(path, { recursive: true });
      } catch (error) {
        // Windows refuses while V8 still holds the SQLite handle.
        if (Deno.build.os !== "windows") throw error;
      }
    },
  };
}

Deno.test("CatalogStore.dropFormerNamespaces: exactly the own, pulled and pending rows remain, and a second drop changes nothing", () => {
  using dir = tempDir();
  const coverage = { dropped: 0, kept: 0 };
  let run = 0;
  fc.assert(
    fc.property(
      fc.uniqueArray(arbRow, {
        maxLength: 12,
        selector: (row) => `${row.namespace}/${row.version}`,
      }),
      fc.subarray(NAMESPACES.filter((namespace) => namespace !== "")),
      fc.constantFrom(...NAMESPACES),
      (rows, pulled, own) => {
        const store = new CatalogStore(join(dir.path, `${++run}.db`));
        try {
          for (const row of rows) store.upsert(catalogRow(row));
          for (const namespace of pulled) {
            store.bulkUpsertForeign(namespace, []);
          }
          store.markPopulated();

          const accounted = (row: Row) =>
            row.namespace === own ||
            (pulled as string[]).includes(row.namespace);
          const former = [
            ...new Set(
              rows.filter((row) => !row.pending && !accounted(row))
                .map((row) => row.namespace),
            ),
          ].sort();
          const remaining = rows
            .filter((row) => row.pending || accounted(row))
            .map((row) => `${row.namespace}/${row.version}/${row.pending}`)
            .sort();

          assertEquals(store.dropFormerNamespaces(own).sort(), former);
          assertEquals(keysOf(store), remaining);
          assertEquals(store.isPopulated(), former.length === 0);

          const generation = store.generation();
          assertEquals(store.dropFormerNamespaces(own), []);
          assertEquals(keysOf(store), remaining);
          assertEquals(store.generation(), generation);
          if (former.length > 0) coverage.dropped++;
          else coverage.kept++;
        } finally {
          store.close();
        }
      },
    ),
    { numRuns: 150 },
  );
  assert(coverage.dropped > 0 && coverage.kept > 0, JSON.stringify(coverage));
});
