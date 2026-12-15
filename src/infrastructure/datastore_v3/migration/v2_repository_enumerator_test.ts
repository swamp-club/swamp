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
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import fc from "fast-check";
import { CatalogStore } from "../../persistence/catalog_store.ts";
import { swampPath } from "../../persistence/paths.ts";
import { FileSystemUnifiedDataRepository } from "../../persistence/unified_data_repository.ts";
import { v2StoreFixture, type V2StoreStep } from "./v2_store_fixture.ts";
import {
  v2NamesFromRepository,
  v2PendingVersions,
} from "./v2_repository_enumerator.ts";

const arbStep: fc.Arbitrary<V2StoreStep> = fc.oneof(
  {
    weight: 5,
    arbitrary: fc.record({
      kind: fc.constant("save" as const),
      model: fc.integer({ min: 0, max: 2 }),
      name: fc.integer({ min: 0, max: 3 }),
      bytes: fc.integer({ min: 1, max: 9000 }),
      keep: fc.integer({ min: 1, max: 5 }),
    }),
  },
  fc.record({
    kind: fc.constant("append" as const),
    model: fc.integer({ min: 0, max: 2 }),
    name: fc.integer({ min: 0, max: 3 }),
  }),
  fc.record({
    kind: fc.constant("delete_version" as const),
    model: fc.integer({ min: 0, max: 2 }),
    name: fc.integer({ min: 0, max: 3 }),
    back: fc.integer({ min: 0, max: 2 }),
  }),
  fc.record({
    kind: fc.constant("delete_name" as const),
    model: fc.integer({ min: 0, max: 2 }),
    name: fc.integer({ min: 0, max: 3 }),
  }),
  fc.record({
    kind: fc.constant("gc" as const),
    model: fc.integer({ min: 0, max: 2 }),
  }),
);

async function sha256(path: string): Promise<string> {
  return createHash("sha256").update(await Deno.readFile(path)).digest("hex");
}

Deno.test("v2NamesFromRepository: every version v2's writers left is listed with its bytes, latest and catalog fields (swamp-club#5378)", async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.array(arbStep, { minLength: 1, maxLength: 25 }),
      async (steps) => {
        await using store = await v2StoreFixture(steps);
        const scratch = await Deno.makeTempDir({ prefix: "swamp-enum-test-" });
        const catalog = new CatalogStore(join(scratch, "catalog.db"));
        try {
          const repository = new FileSystemUnifiedDataRepository(
            store.repoDir,
            join(store.datastoreRoot, "data"),
            catalog,
          );
          const pending = v2PendingVersions(
            swampPath(store.repoDir, "data", "_catalog.db"),
          );
          for await (
            const name of v2NamesFromRepository(
              repository,
              store.datastoreRoot,
              pending,
              AbortSignal.timeout(30_000),
            )
          ) {
            const listed = name.versions.map((v) => v.version);
            assertEquals(listed, [...listed].sort((a, b) => a - b));
            if (name.latest !== undefined) {
              assert(listed.includes(name.latest), `${name.name} latest`);
            }
            for (const version of name.versions) {
              const raw = join(
                store.datastoreRoot,
                ...version.rawPath.split("/"),
              );
              const metadata = join(
                store.datastoreRoot,
                ...version.metadataPath.split("/"),
              );
              // a store v2's writers built has no pending, incomplete or
              // legacy version
              assertEquals(version.exclusion, undefined, version.rawPath);
              assertEquals(version.rawSha256, await sha256(raw));
              assertEquals(version.metadataSha256, await sha256(metadata));
              assert(version.createdAt !== undefined);
            }
          }
        } finally {
          catalog.close();
          await Deno.remove(scratch, { recursive: true });
        }
      },
    ),
    { numRuns: 25 },
  );
});

Deno.test("v2NamesFromRepository: a version whose metadata gives another name or version is excluded as metadata_name_mismatch, as the walk excludes it", async () => {
  await using store = await v2StoreFixture([
    { kind: "save", model: 0, name: 0, bytes: 10, keep: 10 },
    { kind: "save", model: 0, name: 0, bytes: 20, keep: 10 },
  ]);
  const scratch = await Deno.makeTempDir({ prefix: "swamp-enum-test-" });
  const catalog = new CatalogStore(join(scratch, "catalog.db"));
  try {
    const repository = new FileSystemUnifiedDataRepository(
      store.repoDir,
      join(store.datastoreRoot, "data"),
      catalog,
    );
    const list = async () => {
      const all = [];
      for await (
        const name of v2NamesFromRepository(
          repository,
          store.datastoreRoot,
          new Set(),
          AbortSignal.timeout(30_000),
        )
      ) all.push(name);
      return all;
    };
    const [before] = await list();
    const [one, two] = before.versions.map((v) =>
      join(store.datastoreRoot, ...v.metadataPath.split("/"))
    );
    await Deno.writeTextFile(
      one,
      (await Deno.readTextFile(one)).replace(/^name: .*$/m, "name: other"),
    );
    await Deno.writeTextFile(
      two,
      (await Deno.readTextFile(two)).replace(/^version: .*$/m, "version: 9"),
    );
    const [after] = await list();
    assertEquals(
      after.versions.map((v) => v.exclusion),
      ["metadata_name_mismatch", "metadata_name_mismatch"],
    );
  } finally {
    catalog.close();
    await Deno.remove(scratch, { recursive: true });
  }
});

Deno.test("v2PendingVersions: a catalog an older swamp wrote, with no is_pending column, holds no pending versions rather than failing", async () => {
  const dir = await Deno.makeTempDir({ prefix: "swamp-v2-pending-" });
  try {
    const path = join(dir, "_catalog.db");
    const db = new DatabaseSync(path);
    db.exec(
      "CREATE TABLE catalog (type_normalized TEXT, model_id TEXT, data_name TEXT, version INTEGER)",
    );
    db.exec("INSERT INTO catalog VALUES ('t', 'm', 'n', 1)");
    db.close();
    assertEquals(v2PendingVersions(path).size, 0);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
