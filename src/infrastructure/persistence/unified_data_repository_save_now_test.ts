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
import type { TypedChange } from "../../domain/datastore_v3/commit_log_unit_of_work.ts";
import { Data } from "../../domain/data/mod.ts";
import { ModelType } from "../../domain/models/model_type.ts";
import { CatalogStore } from "./catalog_store.ts";
import type { DirectAppend, OpenUnitAppend } from "./repo_unit_of_work.ts";
import { FileSystemUnifiedDataRepository } from "./unified_data_repository.ts";

const TYPE = ModelType.create("test/save-now");
const MODEL_ID = "6f1d2c4e-8a3b-4c5d-9e7f-0a1b2c3d4e5f";
const CONTENT = new TextEncoder().encode('{"settled":false}');

function intent(): Data {
  return Data.create({
    name: "_lifecycle_intent",
    contentType: "application/json",
    lifetime: "infinite",
    garbageCollection: 5,
    streaming: false,
    tags: { type: "resource", specName: "_lifecycle_intent" },
    ownerDefinition: { ownerType: "model-method", ownerRef: MODEL_ID },
  });
}

interface Observed {
  repo: FileSystemUnifiedDataRepository;
  appended: TypedChange[][];
  staged: number;
  saved: number;
}

async function withRepo(
  outcome: OpenUnitAppend | undefined,
  fn: (o: Observed) => Promise<void>,
): Promise<void> {
  const dir = await Deno.makeTempDir({ prefix: "swamp-save-now-" });
  const catalog = new CatalogStore(join(dir, "_catalog.db"));
  const appended: TypedChange[][] = [];
  // only the direct append is faked; its durability, queued included, is the
  // commit-log engine's contract the workflow run checkpointer relies on
  const directAppend: DirectAppend | undefined = outcome === undefined
    ? undefined
    : (changes) => {
      appended.push([...changes]);
      return Promise.resolve(outcome);
    };
  const repo = new FileSystemUnifiedDataRepository(
    dir,
    undefined,
    catalog,
    undefined,
    undefined,
    undefined,
    false,
    undefined,
    undefined,
    undefined,
    false,
    {},
    undefined,
    undefined,
    directAppend,
  );
  const observed: Observed = { repo, appended, staged: 0, saved: 0 };
  const internals = repo as unknown as {
    stageTypedChanges: (...args: unknown[]) => Promise<void>;
    save: (...args: unknown[]) => Promise<unknown>;
  };
  const save = internals.save.bind(repo);
  internals.stageTypedChanges = () => {
    observed.staged++;
    return Promise.resolve();
  };
  internals.save = (...args: unknown[]) => {
    observed.saved++;
    return save(...args);
  };
  try {
    await fn(observed);
  } finally {
    catalog.close();
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
}

for (const outcome of ["committed", "queued"] as const) {
  Deno.test(`saveNow: a direct append that comes back ${outcome} counts as durable, and the version is never staged in the unit`, async () => {
    await withRepo(outcome, async (o) => {
      const result = await o.repo.saveNow(TYPE, MODEL_ID, intent(), CONTENT);
      assertEquals(result.version, 1);
      assertEquals(o.appended.length, 1);
      assertEquals(o.appended[0].length > 0, true);
      assertEquals(o.staged, 0);
      assertEquals(o.saved, 0);
    });
  });
}

for (const outcome of ["unsupported", "no-unit"] as const) {
  Deno.test(`saveNow: a direct append that comes back ${outcome} stages the version as an ordinary save would`, async () => {
    await withRepo(outcome, async (o) => {
      await o.repo.saveNow(TYPE, MODEL_ID, intent(), CONTENT);
      assertEquals(o.appended.length, 1);
      assertEquals(o.staged, 1);
    });
  });
}

Deno.test("saveNow: without a v3 engine it is an ordinary save and appends nothing", async () => {
  await withRepo(undefined, async (o) => {
    const result = await o.repo.saveNow(TYPE, MODEL_ID, intent(), CONTENT);
    assertEquals(result.version, 1);
    assertEquals(o.saved, 1);
    assertEquals(o.appended, []);
  });
});
