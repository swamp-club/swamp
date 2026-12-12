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
import { modelRegistry } from "../../domain/models/model.ts";
import { ModelType } from "../../domain/models/model_type.ts";
import { collect } from "../testing.ts";
import { createLibSwampContext } from "../context.ts";
import {
  createModelLifecycleSetDeps,
  modelLifecycleSet,
  type ModelLifecycleSetEvent,
} from "./lifecycle_set.ts";

async function withBehavior(
  lifecycle: boolean,
  fn: (run: (state: string) => Promise<ModelLifecycleSetEvent[]>) => Promise<
    void
  >,
): Promise<void> {
  const type = ModelType.create(
    `@test/lifecycle-set-${crypto.randomUUID().slice(0, 8)}`,
  );
  withMockedEnv(
    { SWAMP_EXPERIMENTAL_LIFECYCLES: "1" },
    () =>
      modelRegistry.register({
        type,
        version: "2026.12.12.1",
        methods: {
          run: {
            description: "Run",
            arguments: z.object({}),
            execute: () => Promise.resolve({}),
          },
        },
        ...(lifecycle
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
    findByNameGlobal: (name: string) =>
      Promise.resolve(name === "change" ? { definition, type } : null),
    findById: () => Promise.resolve(null),
  } as unknown as DefinitionRepository;
  const catalog = new CatalogStore(":memory:");
  try {
    const deps = createModelLifecycleSetDeps(
      definitions,
      new InMemoryUnifiedDataRepository(catalog),
    );
    await fn((state) =>
      collect<ModelLifecycleSetEvent>(
        modelLifecycleSet(createLibSwampContext(), deps, {
          modelIdOrName: "change",
          state,
        }),
      )
    );
  } finally {
    modelRegistry.invalidateType(type);
    catalog.close();
  }
}

Deno.test("modelLifecycleSet: sets the state and reports the move", async () => {
  await withBehavior(true, async (run) => {
    const events = await run("done");
    const done = events.find((e) => e.kind === "completed");
    assertEquals(done?.kind === "completed" && done.data.state, "done");
    assertEquals(
      done?.kind === "completed" && done.data.previousState,
      "draft",
    );
  });
});

Deno.test("modelLifecycleSet: refuses an unknown state and a type without a lifecycle", async () => {
  await withBehavior(true, async (run) => {
    const error = (await run("nope")).find((e) => e.kind === "error");
    assertEquals(
      error?.kind === "error" && error.error.code,
      "lifecycle_state_unknown",
    );
  });
  await withBehavior(false, async (run) => {
    const error = (await run("done")).find((e) => e.kind === "error");
    assertEquals(
      error?.kind === "error" && error.error.code,
      "lifecycle_absent",
    );
  });
});

Deno.test("modelLifecycleSet: a missing behavior is not found", async () => {
  await withBehavior(true, async () => {
    const definitions = {
      findByNameGlobal: () => Promise.resolve(null),
      findById: () => Promise.resolve(null),
    } as unknown as DefinitionRepository;
    const catalog = new CatalogStore(":memory:");
    try {
      const events = await collect<ModelLifecycleSetEvent>(
        modelLifecycleSet(
          createLibSwampContext(),
          createModelLifecycleSetDeps(
            definitions,
            new InMemoryUnifiedDataRepository(catalog),
          ),
          { modelIdOrName: "ghost", state: "done" },
        ),
      );
      const error = events.find((e) => e.kind === "error");
      assertEquals(error?.kind === "error" && error.error.code, "not_found");
    } finally {
      catalog.close();
    }
  });
});
