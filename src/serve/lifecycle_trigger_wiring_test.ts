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
import { Definition } from "../domain/definitions/definition.ts";
import { LifecycleDefinitionSchema } from "../domain/models/lifecycle.ts";
import { type ModelDefinition, modelRegistry } from "../domain/models/model.ts";
import { ModelType } from "../domain/models/model_type.ts";
import type { RepositoryContext } from "../infrastructure/persistence/repository_factory.ts";
import {
  lifecycleTriggerDeclarations,
  lifecycleTriggerWatch,
  lifecycleTriggerWatches,
} from "./lifecycle_trigger_wiring.ts";

async function withTypes(
  fn: (types: { source: ModelType; target: ModelType }) => Promise<void>,
): Promise<void> {
  const suffix = crypto.randomUUID().slice(0, 8);
  const source = ModelType.create(`@test/wired-source-${suffix}`);
  const target = ModelType.create(`@test/wired-target-${suffix}`);
  const states = {
    states: ["open", "done"],
    transitions: { finish: { from: ["open"], to: "done" } },
  };
  const register = (type: ModelType, triggers?: unknown[]) =>
    modelRegistry.register({
      type,
      version: "2026.12.22.1",
      methods: {
        finish: {
          description: "m",
          arguments: z.object({}),
          execute: () => Promise.resolve({}),
        },
      },
      lifecycle: LifecycleDefinitionSchema.parse({
        ...states,
        ...(triggers ? { triggers } : {}),
      }),
    } as unknown as ModelDefinition);
  try {
    register(source);
    register(target, [{
      on: {
        transition: {
          type: source.normalized,
          to: "done",
          target: "${{ self.name }}",
        },
      },
      run: "finish",
    }]);
    await fn({ source, target });
  } finally {
    modelRegistry.invalidateType(source);
    modelRegistry.invalidateType(target);
  }
}

function repoOf(definitions: Array<[ModelType, Definition]>) {
  const listed: string[] = [];
  const definitionRepo = {
    findById: (type: ModelType, id: string) =>
      Promise.resolve(
        definitions.find(([t, d]) =>
          t.normalized === type.normalized && d.id === id
        )?.[1] ?? null,
      ),
    findAllIncludingAuto: (type: ModelType) => {
      listed.push(type.normalized);
      return Promise.resolve(
        definitions.filter(([t]) => t.normalized === type.normalized)
          .map(([, d]) => d),
      );
    },
  };
  return {
    listed,
    context: { definitionRepo } as unknown as Pick<
      RepositoryContext,
      "definitionRepo"
    >,
  };
}

Deno.test("lifecycleTriggerWatch: finds one behavior, with or without triggers of its own, and lists none", async () => {
  await withTypes(async ({ source, target }) => {
    const a = Definition.create({ name: "a", globalArguments: {} });
    const b = Definition.create({ name: "b", globalArguments: {} });
    const { listed, context } = repoOf([[source, a], [target, b]]);
    const watchOf = lifecycleTriggerWatch(modelRegistry, context);
    assertEquals((await watchOf(source.normalized, a.id))?.behavior, {
      id: a.id,
      name: "a",
      type: source.normalized,
      tags: a.tags,
    });
    assertEquals(
      (await watchOf(target.normalized, b.id))?.lifecycle.triggers?.length,
      1,
    );
    assertEquals(await watchOf(target.normalized, a.id), undefined);
    assertEquals(listed, []);
  });
});

Deno.test("lifecycleTriggerDeclarations: names the type that declares a trigger and the type it watches", async () => {
  await withTypes(({ source, target }) => {
    const { types, onOtherType } = lifecycleTriggerDeclarations(modelRegistry);
    assertEquals(
      [types.has(source.normalized), types.has(target.normalized)],
      [false, true],
    );
    assertEquals([...onOtherType.get(source.normalized)?.keys() ?? []], [
      target.normalized,
    ]);
    return Promise.resolve();
  });
});

Deno.test("lifecycleTriggerWatches: with sources, lists a source before any target exists", async () => {
  await withTypes(async ({ source }) => {
    const a = Definition.create({ name: "a", globalArguments: {} });
    const { context } = repoOf([[source, a]]);
    const watched = lifecycleTriggerWatches(modelRegistry, context);
    const ids = async (includeSources: boolean) =>
      (await watched(includeSources)).map((w) => w.behavior.id);
    assertEquals(await ids(true), [a.id]);
    assertEquals(await ids(false), []);
  });
});
