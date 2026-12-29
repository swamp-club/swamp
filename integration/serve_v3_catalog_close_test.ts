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

import { assertEquals, assertMatch, assertThrows } from "@std/assert";
import { join } from "@std/path";
import { closeServeCatalog } from "../src/cli/v3_teardown.ts";
import { TouchedScopeJournal } from "../src/infrastructure/datastore_v3/touched_scope_journal.ts";
import { v3CatalogPath } from "../src/infrastructure/datastore_v3/record_path_guard.ts";
import { initializeV3Datastore } from "../src/infrastructure/datastore_v3/v3_datastore.ts";
import {
  closeV3Datastores,
  holdV3Writer,
  keepV3WriterMarkers,
  v3DatastoreFor,
} from "../src/infrastructure/datastore_v3/v3_repo_context.ts";
import {
  type CatalogRow,
  CatalogStore,
} from "../src/infrastructure/persistence/catalog_store.ts";
import { ROOT } from "./arch_fitness_helpers.ts";

function row(dataName: string): CatalogRow {
  return {
    namespace: "",
    type_normalized: "test-model",
    model_id: "model-001",
    data_name: dataName,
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
    is_step_latest: 1,
  };
}

/** what a serve stop leaves in the catalog, with `beforeStop` run just before */
async function leftAfterServeStop(
  beforeStop: () => void = () => {},
): Promise<{ dirty: string[]; touched: string[] }> {
  const dir = await Deno.makeTempDir({ prefix: "swamp-serve-catalog-close-" });
  try {
    const datastorePath = join(dir, "datastore");
    const repoDir = join(dir, "repo");
    const config = { type: "filesystem" as const, path: datastorePath };
    await initializeV3Datastore(datastorePath, "test");
    await holdV3Writer(config, repoDir);
    const handle = v3DatastoreFor(repoDir, config);
    const { catalogStore } = handle;
    try {
      // the first catch-up starts the catalog's dirty tracking
      await handle.catchUp();
      catalogStore.upsert(row("changed"));
      // as a commit the replica has not confirmed yet leaves it
      const journal = new TouchedScopeJournal(v3CatalogPath(repoDir));
      try {
        journal.record("unit-1", "", "data/test/type/model-1/touched");
      } finally {
        journal.close();
      }
      assertEquals(catalogStore.dirtyNames().length > 0, true);
      assertEquals(catalogStore.touchedScopes().length, 1);
      beforeStop();
      closeServeCatalog(catalogStore, true);
    } finally {
      await closeV3Datastores();
    }
    assertThrows(() => catalogStore.dirtyNames(), Error, "not open");
    const reopened = new CatalogStore(v3CatalogPath(repoDir));
    try {
      return {
        dirty: reopened.dirtyNames().map((name) => name.data_name),
        touched: reopened.touchedScopes().map((scope) => scope.unit_id),
      };
    } finally {
      reopened.close();
    }
  } finally {
    if (Deno.build.os === "windows") {
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(dir, { recursive: true });
    }
  }
}

Deno.test("serve stop on v3: the teardown forgets dirty names and touched scopes, then closes the catalog", async () => {
  assertEquals(await leftAfterServeStop(), { dirty: [], touched: [] });
});

Deno.test("serve stop on v3: runs that may still be writing keep their dirty names", async () => {
  const left = await leftAfterServeStop(keepV3WriterMarkers);
  assertEquals(left.dirty.includes("changed"), true);
  assertEquals(left.touched, ["unit-1"]);
});

Deno.test("serve: the action closes its catalog only through closeServeCatalog", async () => {
  const source = await Deno.readTextFile(
    join(ROOT, "src", "cli", "commands", "serve.ts"),
  );
  assertMatch(
    source,
    /closeServeCatalog\(\s*repoContext\.catalogStore,\s*v3Location !== undefined,?\s*\)/,
  );
  assertEquals(/\bcatalogStore\??\.close\(/.test(source), false);
});
