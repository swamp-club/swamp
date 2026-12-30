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
import { modelSearchAction } from "../src/cli/commands/model_search.ts";
import { requireInitializedRepoUnlocked } from "../src/cli/repo_context.ts";
import { captureLog } from "../src/presentation/renderers/search_list_test_helpers.ts";
import { initializeTestRepo } from "./test_helpers.ts";
import { ensureDir } from "@std/fs";
import { join } from "@std/path";
import { z } from "zod";
import { CatalogStore } from "../src/infrastructure/persistence/catalog_store.ts";
import { withMockedEnv } from "../src/infrastructure/persistence/path_test_helpers.ts";
import { FileSystemUnifiedDataRepository } from "../src/infrastructure/persistence/unified_data_repository.ts";
import { DataQueryService } from "../src/domain/data/data_query_service.ts";
import type { UnifiedDataRepository } from "../src/domain/data/repositories.ts";
import { Definition } from "../src/domain/definitions/definition.ts";
import { writeLifecycleRecord } from "../src/domain/models/lifecycle_store.ts";
import { modelRegistry } from "../src/domain/models/model.ts";
import { ModelType } from "../src/domain/models/model_type.ts";
import {
  createLifecycleStatesDeps,
  type LifecycleStatesDefinition,
  lookUpLifecycleStates,
} from "../src/libswamp/models/lifecycle_states.ts";

const CONTENT_READS = new Set([
  "getContent",
  "getContentSync",
  "getStoredContentSync",
]);

function counting(repo: UnifiedDataRepository, reads: string[]) {
  return new Proxy(repo, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target);
      if (typeof value !== "function") return value;
      return (...args: unknown[]) => {
        if (CONTENT_READS.has(String(prop))) reads.push(String(args[1]));
        return value.apply(target, args);
      };
    },
  });
}

function register(type: ModelType, withLifecycle: boolean): void {
  withMockedEnv({}, () =>
    modelRegistry.register({
      type,
      version: "2026.12.14.1",
      methods: {
        submit: {
          description: "Submit",
          arguments: z.object({}),
          execute: () => Promise.resolve({}),
        },
      },
      ...(withLifecycle
        ? {
          lifecycle: {
            states: ["draft", "review", "done"],
            initial: "draft",
            final: ["done"],
            transitions: {
              submit: { from: ["draft"], to: "review" },
              finish: { from: ["review"], to: "done" },
            },
          },
        }
        : {}),
    }));
}

Deno.test("lookUpLifecycleStates: lifecycle-less behaviors cost no reads or type loads, and record reads are bounded by lifecycle behaviors with a record", async () => {
  const repoDir = await Deno.makeTempDir({ prefix: "swamp-state-count-" });
  const lifecycleType = ModelType.create(
    `@test/count-life-${crypto.randomUUID().slice(0, 8)}`,
  );
  const plainType = ModelType.create(
    `@test/count-plain-${crypto.randomUUID().slice(0, 8)}`,
  );
  register(lifecycleType, true);
  register(plainType, false);
  const catalog = new CatalogStore(join(repoDir, "_catalog.db"));
  try {
    await ensureDir(join(repoDir, ".swamp", "data"));
    const dataRepo = new FileSystemUnifiedDataRepository(
      repoDir,
      undefined,
      catalog,
    );
    const definitions: LifecycleStatesDefinition[] = [];
    const plainIds = new Set<string>();
    const write = async (type: ModelType, state: string | undefined) => {
      const d = Definition.create({ name: `b-${definitions.length}` });
      definitions.push({
        id: d.id,
        name: d.name,
        type: type.normalized,
        tags: {},
      });
      if (type === plainType) plainIds.add(d.id);
      if (state === undefined) return;
      await writeLifecycleRecord({
        repo: dataRepo,
        type,
        modelId: d.id,
        behaviorName: d.name,
      }, {
        state,
        previousState: "draft",
        method: "submit",
        lifecycleOwner: type.normalized,
        transitionedAt: "2026-12-14T00:00:00.000Z",
      });
    };
    // plain behaviors carry a record named like a lifecycle's, which a
    // filter on type must still never read
    for (let i = 0; i < 30; i++) await write(plainType, "review");
    for (let i = 0; i < 4; i++) await write(lifecycleType, "review");
    for (let i = 0; i < 6; i++) await write(lifecycleType, "done");
    for (let i = 0; i < 5; i++) await write(lifecycleType, undefined);

    const reads: string[] = [];
    const loaded: string[] = [];
    const deps = createLifecycleStatesDeps(
      new DataQueryService(catalog, counting(dataRepo, reads)),
      dataRepo,
    );
    const countedDeps = {
      ...deps,
      typeDefinition: (type: string) => {
        loaded.push(type);
        return deps.typeDefinition(type);
      },
    };
    const run = async (states: string[]) => {
      reads.length = 0;
      loaded.length = 0;
      const found = await lookUpLifecycleStates(countedDeps, definitions, {
        states,
      });
      return {
        matched: found.states.size,
        reads: reads.length,
        plainReads: reads.filter((id) => plainIds.has(id)).length,
        loaded: [...loaded],
      };
    };

    const review = await run(["review"]);
    assertEquals(review.matched, 4);
    assertEquals(review.plainReads, 0);
    assertEquals(review.loaded, [lifecycleType.normalized]);
    const draft = await run(["draft"]);
    assertEquals(draft.matched, 5);
    assertEquals(draft.plainReads, 0);
    const unknown = await run(["unknown"]);
    assertEquals(unknown.matched, 0);
    assertEquals(unknown.plainReads, 0);
    // the catalog reads a record's body to check its state, so a query costs
    // up to one body per lifecycle record (two reads each), never per behavior
    const lifecycleRecords = 10;
    for (const counted of [review, draft, unknown]) {
      assert(counted.reads <= 2 * lifecycleRecords, `${counted.reads} reads`);
      assertEquals(counted.loaded, [lifecycleType.normalized]);
    }
  } finally {
    modelRegistry.invalidateType(lifecycleType);
    modelRegistry.invalidateType(plainType);
    catalog.close();
    await Deno.remove(repoDir, { recursive: true }).catch((error) => {
      if (Deno.build.os !== "windows") throw error;
    });
  }
});

Deno.test("behavior search: plain search opens no auto-definition, --state only those of types that may carry a lifecycle, --auto every one", async () => {
  const repoDir = await Deno.realPath(
    await Deno.makeTempDir({ prefix: "swamp-auto-count-" }),
  );
  const lifecycleType = ModelType.create(
    `@test/count-life-${crypto.randomUUID().slice(0, 8)}`,
  );
  const plainType = ModelType.create(
    `@test/count-plain-${crypto.randomUUID().slice(0, 8)}`,
  );
  register(lifecycleType, true);
  register(plainType, false);
  const readTextFile = Deno.readTextFile;
  try {
    await initializeTestRepo(repoDir);
    const { repoContext } = await requireInitializedRepoUnlocked({
      repoDir,
      outputMode: "json",
    });
    for (const [type, count] of [[lifecycleType, 3], [plainType, 5]] as const) {
      for (let i = 0; i < count; i++) {
        await repoContext.autoDefinitionRepo.save(
          type,
          Definition.create({ name: `${count}-${i}` }),
        );
      }
    }
    repoContext.catalogStore.close();
    const autoDir = join(repoDir, ".swamp", "auto-definitions");
    const search = async (options: Record<string, unknown>) => {
      let opened = 0;
      Deno.readTextFile = (path, readOptions) => {
        if (String(path).startsWith(autoDir)) opened++;
        return readTextFile(path, readOptions);
      };
      try {
        const lines = await withMockedEnv(
          {
            SWAMP_CONFIG_DIR: join(repoDir, "config"),
            SWAMP_SERVE_URL: undefined,
            SWAMP_SERVER_URL: undefined,
          },
          () =>
            captureLog(() =>
              modelSearchAction({ repoDir, json: true, ...options })
            ),
        );
        const found = JSON.parse(lines.join("\n")).results.length;
        return { opened, found };
      } finally {
        Deno.readTextFile = readTextFile;
      }
    };

    assertEquals(await search({}), { opened: 0, found: 0 });
    assertEquals(await search({ state: "draft" }), { opened: 3, found: 3 });
    assertEquals(await search({ auto: true }), { opened: 8, found: 8 });
  } finally {
    modelRegistry.invalidateType(lifecycleType);
    modelRegistry.invalidateType(plainType);
    await Deno.remove(repoDir, { recursive: true }).catch((error) => {
      if (Deno.build.os !== "windows") throw error;
    });
  }
});
