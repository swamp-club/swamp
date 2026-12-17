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
import fc from "fast-check";
import { CatalogStore } from "../../infrastructure/persistence/catalog_store.ts";
import { InMemoryUnifiedDataRepository } from "../../infrastructure/persistence/in_memory_data_repository.ts";
import {
  type LifecycleWriteKey,
  readLifecycleHistory,
  writeLifecycleRecord,
} from "./lifecycle_store.ts";
import { ModelType } from "./model_type.ts";

Deno.test("readLifecycleHistory: pages from the newest, each before taken from the last nextBefore, give every version once, newest first", async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.integer({ min: 0, max: 25 }),
      fc.integer({ min: 1, max: 30 }),
      async (versions, limit) => {
        const catalog = new CatalogStore(":memory:");
        try {
          const key: LifecycleWriteKey = {
            repo: new InMemoryUnifiedDataRepository(catalog),
            type: ModelType.create("@test/history-property"),
            modelId: crypto.randomUUID(),
            behaviorName: "change-1",
          };
          for (let i = 0; i < versions; i++) {
            await writeLifecycleRecord(key, {
              state: `s${i}`,
              previousState: null,
              method: "run",
              lifecycleOwner: "@test/history-property",
              transitionedAt: new Date(i * 1000).toISOString(),
            });
          }
          const seen: number[] = [];
          let before: number | undefined;
          let pages = 0;
          do {
            const page = await readLifecycleHistory(key, {
              limit,
              ...(before !== undefined ? { before } : {}),
            });
            assertEquals(page.entries.length <= limit, true);
            seen.push(...page.entries.map((e) => e.version));
            before = page.nextBefore;
            pages++;
          } while (before !== undefined && pages <= versions + 1);
          assertEquals(
            seen,
            Array.from({ length: versions }, (_, i) => versions - i),
          );
          assertEquals(pages, Math.max(1, Math.ceil(versions / limit)));
        } finally {
          catalog.close();
        }
      },
    ),
    { numRuns: 60 },
  );
});
