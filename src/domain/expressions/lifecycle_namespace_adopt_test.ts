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

import { assertEquals, assertRejects } from "@std/assert";
import { ensureDir } from "@std/fs";
import { join } from "@std/path";
import { z } from "zod";
import { CelEvaluator } from "../../infrastructure/cel/cel_evaluator.ts";
import { CatalogStore } from "../../infrastructure/persistence/catalog_store.ts";
import { withMockedEnv } from "../../infrastructure/persistence/path_test_helpers.ts";
import { FileSystemUnifiedDataRepository } from "../../infrastructure/persistence/unified_data_repository.ts";
import { YamlDefinitionRepository } from "../../infrastructure/persistence/yaml_definition_repository.ts";
import { Definition } from "../definitions/definition.ts";
import type { AdoptFunction } from "../models/lifecycle.ts";
import { writeLifecycleRecord } from "../models/lifecycle_store.ts";
import { modelRegistry } from "../models/model.ts";
import { ModelType } from "../models/model_type.ts";
import { RunSensitiveValues } from "../secrets/mod.ts";
import { ModelResolver } from "./model_resolver.ts";

type Call = { method: string; args: unknown[] };

function counting<T extends object>(target: T, calls: Call[]): T {
  return new Proxy(target, {
    get(t, prop) {
      const value = Reflect.get(t, prop, t);
      if (typeof value !== "function") return value;
      return (...args: unknown[]) => {
        calls.push({ method: String(prop), args });
        return value.apply(t, args);
      };
    },
  });
}

function registerType(adopt: AdoptFunction | undefined): ModelType {
  const type = ModelType.create(
    `@test/lifecycle-adopt-cel-${crypto.randomUUID().slice(0, 8)}`,
  );
  withMockedEnv(
    {},
    () =>
      modelRegistry.register({
        type,
        version: "2026.12.12.1",
        methods: {
          plan: {
            description: "Plan",
            arguments: z.object({}),
            execute: () => Promise.resolve({}),
          },
          finish: {
            description: "Finish",
            arguments: z.object({}),
            execute: () => Promise.resolve({}),
          },
        },
        lifecycle: {
          states: ["draft", "planned", "done"],
          initial: "draft",
          final: ["done"],
          transitions: {
            plan: { from: ["draft"], to: "planned" },
            finish: { from: ["planned"], to: "done" },
          },
          ...(adopt ? { adopt } : {}),
        },
      }),
  );
  return type;
}

interface World {
  resolver: ModelResolver;
  dataRepo: FileSystemUnifiedDataRepository;
  dataCalls: Call[];
  subject: { type: ModelType; id: string };
}

async function withWorld(
  adopt: AdoptFunction | undefined,
  fn: (w: World) => Promise<void>,
): Promise<void> {
  const repoDir = await Deno.makeTempDir({ prefix: "swamp-adopt-cel-" });
  const type = registerType(adopt);
  const catalog = new CatalogStore(join(repoDir, "_catalog.db"));
  try {
    await ensureDir(join(repoDir, ".swamp", "data"));
    await ensureDir(join(repoDir, "models"));
    const defRepo = new YamlDefinitionRepository(repoDir);
    const legacy = Definition.create({ name: "legacy" });
    await defRepo.save(type, legacy);
    const dataRepo = new FileSystemUnifiedDataRepository(
      repoDir,
      undefined,
      catalog,
    );
    const dataCalls: Call[] = [];
    const resolver = new ModelResolver(defRepo, {
      repoDir,
      dataRepo: counting(dataRepo, dataCalls),
    });
    await fn({
      resolver,
      dataRepo,
      dataCalls,
      subject: { type, id: legacy.id },
    });
  } finally {
    modelRegistry.invalidateType(type);
    catalog.close();
    await Deno.remove(repoDir, { recursive: true }).catch((error) => {
      if (Deno.build.os !== "windows") throw error;
    });
  }
}

const evaluator = new CelEvaluator();

async function contexts(w: World) {
  return {
    light: w.resolver.buildLightContext(new RunSensitiveValues()),
    full: await w.resolver.buildContext(new RunSensitiveValues()),
  };
}

function recordPlanned(w: World) {
  return writeLifecycleRecord(
    {
      repo: w.dataRepo,
      type: w.subject.type,
      modelId: w.subject.id,
      behaviorName: "legacy",
    },
    {
      state: "planned",
      previousState: "draft",
      method: "plan",
      lifecycleOwner: w.subject.type.normalized,
      transitionedAt: "2026-12-12T00:00:00.000Z",
    },
  );
}

/** the data names an evaluation read, in order */
function dataNamesRead(calls: Call[]): unknown[] {
  return calls.map((c) => c.args[2]);
}

Deno.test("data.lifecycleState: adopt's state with no record, the same in the light and full contexts", async () => {
  await withWorld(() => "planned", async (w) => {
    for (const [label, ctx] of Object.entries(await contexts(w))) {
      assertEquals(
        await evaluator.evaluateAsync("data.lifecycleState('legacy')", ctx),
        "planned",
        label,
      );
    }
  });
});

Deno.test("data.lifecycleState: a failing adopt is lifecycle_invalid in both contexts, never the initial state", async () => {
  for (
    const adopt of [
      () => "archived",
      () => {
        throw new Error("boom");
      },
    ] as AdoptFunction[]
  ) {
    await withWorld(adopt, async (w) => {
      for (const [label, ctx] of Object.entries(await contexts(w))) {
        const error = await assertRejects(() =>
          evaluator.evaluateAsync("data.lifecycleState('legacy')", ctx)
        );
        assertEquals(
          String((error as Error).message).includes("adopt"),
          true,
          label,
        );
      }
    });
  }
});

Deno.test("data.lifecycleState: with a record, adopt is never called and the reads match a type without adopt", async () => {
  let calls = 0;
  const reads: Record<string, unknown[]> = {};
  for (
    const [label, adopt] of [
      ["with adopt", () => {
        calls++;
        return "done";
      }],
      ["without adopt", undefined],
    ] as Array<[string, AdoptFunction | undefined]>
  ) {
    await withWorld(adopt, async (w) => {
      await recordPlanned(w);
      w.dataCalls.length = 0;
      const { light } = await contexts(w);
      assertEquals(
        await evaluator.evaluateAsync("data.lifecycleState('legacy')", light),
        "planned",
      );
      reads[label] = dataNamesRead(w.dataCalls);
    });
  }
  assertEquals(calls, 0);
  assertEquals(reads["with adopt"], reads["without adopt"]);
});

Deno.test("data.lifecycleState: a type without adopt reads only its lifecycle record", async () => {
  await withWorld(undefined, async (w) => {
    const { light } = await contexts(w);
    w.dataCalls.length = 0;
    assertEquals(
      await evaluator.evaluateAsync("data.lifecycleState('legacy')", light),
      "draft",
    );
    assertEquals(
      dataNamesRead(w.dataCalls).filter((name) => name !== "_lifecycle"),
      [],
    );
  });
});

Deno.test("data.lifecycleState: a failing adopt's error names adopt once before the reason", async () => {
  const adopt = (() => {
    throw new Error("boom");
  }) as AdoptFunction;
  await withWorld(adopt, async (w) => {
    for (const [label, ctx] of Object.entries(await contexts(w))) {
      const error = await assertRejects(() =>
        evaluator.evaluateAsync("data.lifecycleState('legacy')", ctx)
      );
      const message = String((error as Error).message);
      // the evaluator wraps the refusal, so its code is on the cause
      assertEquals(
        (error as { cause?: { code?: string } }).cause?.code,
        "lifecycle_invalid",
        label,
      );
      assertEquals(message.includes("adopt cannot give"), false, label);
      assertEquals(
        message.includes("its state cannot be adopted: adopt threw: boom"),
        true,
        label,
      );
    }
  });
});
