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
import { dirname, join } from "@std/path";
import { Data } from "../src/domain/data/data.ts";
import { SOLO_NAMESPACE } from "../src/domain/data/namespace.ts";
import { ModelType } from "../src/domain/models/model_type.ts";
import { CatalogStore } from "../src/infrastructure/persistence/catalog_store.ts";
import { FileSystemUnifiedDataRepository } from "../src/infrastructure/persistence/unified_data_repository.ts";
import { v3OwedFileHook } from "../src/infrastructure/datastore_v3/lazy_hydration.ts";
import { fakeLazyHydration } from "../src/infrastructure/datastore_v3/lazy_hydration_test_helpers.ts";
import {
  hydrateV3BehaviorPartition,
  registerV3LazyCheckoutForTesting,
} from "../src/infrastructure/datastore_v3/v3_repo_context.ts";

const type = ModelType.create("test/lock-budget");

Deno.test("lock hydration budget: a lock that stops at its budget leaves an owed file to its read, which still sees its content (swamp-club#5219)", async () => {
  const dir = await Deno.makeTempDir({ prefix: "swamp-lock-budget-" });
  const catalog = new CatalogStore(join(dir, "_catalog.db"));
  const owedPaths = new Set<string>();
  const content = new TextEncoder().encode(
    '{"state":"written by another member"}',
  );
  const lazy = fakeLazyHydration({
    owedPaths,
    onHydrate: async (absPath) => {
      await Deno.mkdir(dirname(absPath), { recursive: true });
      await Deno.writeFile(absPath, content);
    },
  });
  // the partition is far larger than the budget: it never finishes on its own
  let partitionCalls = 0;
  lazy.hydrateOwedPartition = (_namespace, _partition, signal) => {
    partitionCalls++;
    return new Promise((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), {
        once: true,
      });
    });
  };
  using _checkout = registerV3LazyCheckoutForTesting(crypto.randomUUID(), {
    path: dir,
    namespace: SOLO_NAMESPACE,
    lazy,
    runPartitionsOf: () => [],
  });
  try {
    const repo = new FileSystemUnifiedDataRepository(
      dir,
      undefined,
      catalog,
      undefined,
      v3OwedFileHook(lazy),
      SOLO_NAMESPACE,
    );
    const modelId = crypto.randomUUID();
    await repo.save(
      type,
      modelId,
      Data.create({
        name: "state",
        contentType: "application/json",
        lifetime: "infinite",
        garbageCollection: 5,
        tags: { type: "resource" },
        ownerDefinition: { ownerType: "model-method", ownerRef: "run" },
      }),
      content,
    );
    const raw = repo.getContentPath(type, modelId, "state", 1);
    await Deno.remove(raw);
    owedPaths.add(raw);

    await hydrateV3BehaviorPartition(dir, type.normalized, modelId, 20);

    assertEquals(partitionCalls, 1);
    assertEquals(owedPaths.has(raw), true, "the lock left the file owed");
    assertEquals(
      await repo.getContent(type, modelId, "state"),
      content,
      "the read hydrated it on demand",
    );
    assertEquals(owedPaths.has(raw), false);
  } finally {
    catalog.close();
    if (Deno.build.os === "windows") {
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(dir, { recursive: true });
    }
  }
});
