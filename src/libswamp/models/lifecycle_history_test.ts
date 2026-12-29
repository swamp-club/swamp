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
import { z } from "zod";
import { CatalogStore } from "../../infrastructure/persistence/catalog_store.ts";
import { InMemoryUnifiedDataRepository } from "../../infrastructure/persistence/in_memory_data_repository.ts";
import { withMockedEnv } from "../../infrastructure/persistence/path_test_helpers.ts";
import { Definition } from "../../domain/definitions/definition.ts";
import type { DefinitionRepository } from "../../domain/definitions/repositories.ts";
import type { LifecycleRecord } from "../../domain/models/lifecycle.ts";
import { writeLifecycleRecord } from "../../domain/models/lifecycle_store.ts";
import { modelRegistry } from "../../domain/models/model.ts";
import { ModelType } from "../../domain/models/model_type.ts";
import { collect } from "../testing.ts";
import { createLibSwampContext } from "../context.ts";
import {
  createModelLifecycleHistoryDeps,
  modelLifecycleHistory,
  type ModelLifecycleHistoryEvent,
  type ModelLifecycleHistoryInput,
} from "./lifecycle_history.ts";

async function withBehavior(
  options: { lifecycle: boolean; records: LifecycleRecord[] },
  fn: (
    history: (
      input?: Partial<ModelLifecycleHistoryInput>,
    ) => Promise<ModelLifecycleHistoryEvent[]>,
  ) => Promise<void>,
): Promise<void> {
  const type = ModelType.create(
    `@test/lifecycle-history-${crypto.randomUUID().slice(0, 8)}`,
  );
  withMockedEnv(
    {},
    () =>
      modelRegistry.register({
        type,
        version: "2026.12.17.1",
        methods: {
          run: {
            description: "Run",
            arguments: z.object({}),
            execute: () => Promise.resolve({}),
          },
        },
        ...(options.lifecycle
          ? {
            lifecycle: {
              states: ["draft", "done"],
              initial: "draft",
              final: ["done"],
              transitions: { run: { from: ["draft"], to: "done" } },
            },
          }
          : {}),
      }),
  );
  const definition = Definition.create({ name: "change" });
  const definitions = {
    findById: (asked: ModelType, id: string) =>
      Promise.resolve(
        asked.normalized === type.normalized && id === definition.id
          ? definition
          : null,
      ),
  } as unknown as DefinitionRepository;
  const catalog = new CatalogStore(":memory:");
  try {
    const repo = new InMemoryUnifiedDataRepository(catalog);
    for (const record of options.records) {
      await writeLifecycleRecord(
        { repo, type, modelId: definition.id, behaviorName: "change" },
        record,
      );
    }
    const deps = createModelLifecycleHistoryDeps(definitions, repo);
    await fn((input = {}) =>
      collect<ModelLifecycleHistoryEvent>(
        modelLifecycleHistory(createLibSwampContext(), deps, {
          modelType: type,
          modelId: definition.id,
          ...input,
        }),
      )
    );
  } finally {
    catalog.close();
    modelRegistry.invalidateType(type);
  }
}

const RUN: LifecycleRecord = {
  state: "done",
  previousState: "draft",
  method: "run",
  lifecycleOwner: "@test/x",
  transitionedAt: "2026-12-17T00:00:01.000Z",
  runId: "run-1",
};
const BY_HAND: LifecycleRecord = {
  state: "draft",
  previousState: "done",
  method: null,
  lifecycleOwner: "@test/x",
  transitionedAt: "2026-12-17T00:00:02.000Z",
};

function completed(events: ModelLifecycleHistoryEvent[]) {
  const last = events.at(-1);
  if (last?.kind !== "completed") throw new Error(JSON.stringify(last));
  return last.data;
}

function refusal(events: ModelLifecycleHistoryEvent[]) {
  const last = events.at(-1);
  return last?.kind === "error" ? last.error.code : undefined;
}

Deno.test("modelLifecycleHistory: newest first, marking a hand-set record and carrying counts, limited and chain only when present", async () => {
  await withBehavior(
    {
      lifecycle: true,
      records: [
        {
          ...RUN,
          counts: { run: 2 },
          limited: true,
          chain: { id: "c1", depth: 3 },
        },
        BY_HAND,
      ],
    },
    async (history) => {
      const data = completed(await history());
      assertEquals(data.modelName, "change");
      assertEquals(data.records, [
        {
          version: 2,
          state: "draft",
          previousState: "done",
          method: null,
          setByHand: true,
          transitionedAt: "2026-12-17T00:00:02.000Z",
        },
        {
          version: 1,
          state: "done",
          previousState: "draft",
          method: "run",
          setByHand: false,
          transitionedAt: "2026-12-17T00:00:01.000Z",
          runId: "run-1",
          counts: { run: 2 },
          limited: true,
          chain: { id: "c1", depth: 3 },
        },
      ]);
      assertEquals(data.nextBefore, undefined);
    },
  );
});

Deno.test("modelLifecycleHistory: limit and before page through the versions", async () => {
  await withBehavior(
    { lifecycle: true, records: [RUN, BY_HAND, RUN] },
    async (history) => {
      const first = completed(await history({ limit: 2 }));
      assertEquals(first.records.map((r) => r.version), [3, 2]);
      assertEquals(first.nextBefore, 2);
      const rest = completed(await history({ limit: 2, before: 2 }));
      assertEquals(rest.records.map((r) => r.version), [1]);
      assertEquals(rest.nextBefore, undefined);
    },
  );
});

Deno.test("modelLifecycleHistory: refuses a limit out of 1..500 and a before below 1", async () => {
  await withBehavior({ lifecycle: true, records: [RUN] }, async (history) => {
    for (const input of [{ limit: 0 }, { limit: 501 }, { limit: 1.5 }]) {
      assertEquals(
        refusal(await history(input)),
        "validation_failed",
        JSON.stringify(input),
      );
    }
    assertEquals(refusal(await history({ before: 0 })), "validation_failed");
    assertEquals(completed(await history({ limit: 500 })).records.length, 1);
  });
});

Deno.test("modelLifecycleHistory: a behavior with no records has an empty history, and records outlive a removed lifecycle", async () => {
  await withBehavior({ lifecycle: false, records: [] }, async (history) => {
    assertEquals(completed(await history()).records, []);
  });
  await withBehavior({ lifecycle: false, records: [RUN] }, async (history) => {
    assertEquals(completed(await history()).records.length, 1);
  });
  await withBehavior({ lifecycle: true, records: [] }, async (history) => {
    assertEquals(completed(await history()).records, []);
  });
});
