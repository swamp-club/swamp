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

import {
  assertEquals,
  assertRejects,
  assertStringIncludes,
  assertThrows,
} from "@std/assert";
import { ensureDir } from "@std/fs";
import { join } from "@std/path";
import { z } from "zod";
import { CelEvaluator } from "../../infrastructure/cel/cel_evaluator.ts";
import { CatalogStore } from "../../infrastructure/persistence/catalog_store.ts";
import { withMockedEnv } from "../../infrastructure/persistence/path_test_helpers.ts";
import { FileSystemUnifiedDataRepository } from "../../infrastructure/persistence/unified_data_repository.ts";
import { YamlDefinitionRepository } from "../../infrastructure/persistence/yaml_definition_repository.ts";
import { Definition } from "../definitions/definition.ts";
import { writeLifecycleRecord } from "../models/lifecycle_store.ts";
import { modelRegistry } from "../models/model.ts";
import { ModelType } from "../models/model_type.ts";
import { RunSensitiveValues } from "../secrets/mod.ts";
import { analyzeExpression } from "./expression_references.ts";
import { hasStepOutputDependency } from "./dependency_extractor.ts";
import {
  containsSwampExpression,
  isForeignExpression,
} from "./swamp_namespaces.ts";
import { InvalidExpressionError } from "./errors.ts";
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

function registerType(withLifecycle: boolean): ModelType {
  const type = ModelType.create(
    `@test/lifecycle-cel-${crypto.randomUUID().slice(0, 8)}`,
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
        ...(withLifecycle
          ? {
            lifecycle: {
              states: ["draft", "planned", "done"],
              initial: "draft",
              final: ["done"],
              transitions: {
                plan: { from: ["draft"], to: "planned" },
                finish: { from: ["planned"], to: "done" },
              },
            },
          }
          : {}),
      }),
  );
  return type;
}

interface World {
  resolver: ModelResolver;
  defRepo: YamlDefinitionRepository;
  dataRepo: FileSystemUnifiedDataRepository;
  defCalls: Call[];
  dataCalls: Call[];
  change: { type: ModelType; id: string };
  plain: { type: ModelType; id: string };
}

async function withWorld(fn: (w: World) => Promise<void>): Promise<void> {
  const repoDir = await Deno.makeTempDir({ prefix: "swamp-lifecycle-cel-" });
  const lifecycleType = registerType(true);
  const plainType = registerType(false);
  const catalog = new CatalogStore(join(repoDir, "_catalog.db"));
  try {
    await ensureDir(join(repoDir, ".swamp", "data"));
    await ensureDir(join(repoDir, "models"));
    const defRepo = new YamlDefinitionRepository(repoDir);
    const change = Definition.create({ name: "change" });
    const plain = Definition.create({ name: "plain" });
    await defRepo.save(lifecycleType, change);
    await defRepo.save(plainType, plain);
    const dataRepo = new FileSystemUnifiedDataRepository(
      repoDir,
      undefined,
      catalog,
    );
    const defCalls: Call[] = [];
    const dataCalls: Call[] = [];
    const resolver = new ModelResolver(counting(defRepo, defCalls), {
      repoDir,
      dataRepo: counting(dataRepo, dataCalls),
    });
    await fn({
      resolver,
      defRepo,
      dataRepo,
      defCalls,
      dataCalls,
      change: { type: lifecycleType, id: change.id },
      plain: { type: plainType, id: plain.id },
    });
  } finally {
    modelRegistry.invalidateType(lifecycleType);
    modelRegistry.invalidateType(plainType);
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

Deno.test("data.lifecycleState: the initial state before any record, in the light and full contexts", async () => {
  await withWorld(async (w) => {
    for (const [label, ctx] of Object.entries(await contexts(w))) {
      assertEquals(
        await evaluator.evaluateAsync("data.lifecycleState('change')", ctx),
        "draft",
        label,
      );
    }
  });
});

Deno.test("data.lifecycleState: the recorded state after a transition", async () => {
  await withWorld(async (w) => {
    await writeLifecycleRecord(
      {
        repo: w.dataRepo,
        type: w.change.type,
        modelId: w.change.id,
        behaviorName: "change",
      },
      {
        state: "planned",
        previousState: "draft",
        method: "plan",
        lifecycleOwner: w.change.type.normalized,
        transitionedAt: "2026-12-12T00:00:00.000Z",
      },
    );
    for (const [label, ctx] of Object.entries(await contexts(w))) {
      assertEquals(
        await evaluator.evaluateAsync(
          "data.lifecycleState('change') == 'planned'",
          ctx,
        ),
        true,
        label,
      );
    }
  });
});

Deno.test("data.lifecycleState: null for a behavior whose type has no lifecycle", async () => {
  await withWorld(async (w) => {
    for (const [label, ctx] of Object.entries(await contexts(w))) {
      assertEquals(
        await evaluator.evaluateAsync("data.lifecycleState('plain')", ctx),
        null,
        label,
      );
    }
  });
});

Deno.test("data.lifecycleState: an unreadable record is an evaluation error naming it", async () => {
  await withWorld(async (w) => {
    const real = w.dataRepo.getContent.bind(w.dataRepo);
    w.dataRepo.getContent = (type, id, name, version) =>
      name === "_lifecycle"
        ? Promise.resolve(new TextEncoder().encode("not json"))
        : real(type, id, name, version);
    const ctx = w.resolver.buildLightContext(new RunSensitiveValues());
    const error = await assertRejects(
      () => evaluator.evaluateAsync("data.lifecycleState('change')", ctx),
      InvalidExpressionError,
    );
    assertStringIncludes(error.message, "_lifecycle");
    assertStringIncludes(error.message, '"change"');
  });
});

Deno.test("data.lifecycleState: an unknown, namespaced or id argument is an error naming it", async () => {
  await withWorld(async (w) => {
    const ctx = w.resolver.buildLightContext(new RunSensitiveValues());
    for (
      const [arg, says] of [
        ["nope", 'no behavior named "nope"'],
        ["team:change", '"team:change"'],
        [w.change.id, "not an id"],
      ]
    ) {
      const error = await assertRejects(
        () => evaluator.evaluateAsync(`data.lifecycleState('${arg}')`, ctx),
        InvalidExpressionError,
      );
      assertStringIncludes(error.message, says);
    }
  });
});

Deno.test("data.lifecycleState: building either context and evaluating other expressions reads nothing for it; one call is one _lifecycle read", async () => {
  await withWorld(async (w) => {
    const lifecycleReads = () =>
      w.dataCalls.filter((c) => c.args.includes("_lifecycle")).length;
    const { light, full } = await contexts(w);
    const afterBuild = {
      def: w.defCalls.length,
      data: w.dataCalls.length,
    };
    for (const ctx of [light, full]) {
      for (
        const expr of [
          "1 + 1",
          "env.HOME != ''",
          "data.latest('change', 'missing') == null",
        ]
      ) {
        await evaluator.evaluateAsync(expr, ctx);
      }
    }
    await evaluator.evaluateAsync(
      "has(model.change) && model.change.definition.name == 'change'",
      full,
    );
    assertEquals(lifecycleReads(), 0);
    assertEquals(
      w.defCalls.slice(afterBuild.def).filter((c) =>
        c.method === "findByNameGlobal" && c.args[0] !== "change"
      ),
      [],
    );

    const before = { data: w.dataCalls.length, lifecycle: lifecycleReads() };
    await evaluator.evaluateAsync("data.lifecycleState('change')", light);
    assertEquals(lifecycleReads() - before.lifecycle, 1);
    assertEquals(w.dataCalls.length - before.data, 1);
    assertEquals(afterBuild.data <= before.data, true);
  });
});

Deno.test("analyzeExpression: data.lifecycleState('x') reads x's data, and a computed name reads data wide", () => {
  const named = analyzeExpression("data.lifecycleState('change') == 'planned'");
  assertEquals([...named.dataTargets], ["change"]);
  assertEquals(named.dataWide, false);
  assertEquals(
    analyzeExpression("data.lifecycleState(inputs.name)").dataWide,
    true,
  );
});

Deno.test("data.lifecycleState: the synchronous evaluator refuses it, as it does data.latest", async () => {
  await withWorld((w) => {
    const ctx = w.resolver.buildLightContext(new RunSensitiveValues());
    const lifecycle = assertThrows(() =>
      evaluator.evaluate("data.lifecycleState('change')", ctx)
    );
    const data = assertThrows(() =>
      evaluator.evaluate("data.latest('change', 'x')", ctx)
    );
    assertEquals(
      (lifecycle as Error).constructor.name,
      (data as Error).constructor.name,
    );
    return Promise.resolve();
  });
});

Deno.test("hasStepOutputDependency: data.lifecycleState defers a step input to step time, exactly as data.latest does", () => {
  for (
    const [lifecycle, latest] of [
      ["data.lifecycleState('change')", "data.latest('change', 'x')"],
      ["inputs.data.lifecycleState", "inputs.data.latest"],
      ["my_data.lifecycleState('x')", "my_data.latest('x', 'y')"],
    ]
  ) {
    assertEquals(
      hasStepOutputDependency(lifecycle),
      hasStepOutputDependency(latest),
      lifecycle,
    );
  }
  assertEquals(hasStepOutputDependency("data.lifecycleState('change')"), true);
});

Deno.test("no new root: ${{ lifecycle.* }} text stays foreign, as on main, while data.lifecycleState is swamp's", () => {
  for (const e of ["lifecycle.stage", "lifecycle.state('x')", "lifecycle"]) {
    assertEquals(isForeignExpression(e), true, e);
  }
  assertEquals(containsSwampExpression("${{ lifecycle.stage }}"), false);
  assertEquals(isForeignExpression("data.lifecycleState('x')"), false);
  assertEquals(
    containsSwampExpression("${{ data.lifecycleState('x') }}"),
    true,
  );
});

Deno.test("no new root: a user name `lifecycle` (self field, input, macro or cel.bind variable) evaluates as before", () => {
  const ctx = {
    self: { lifecycle: "item" },
    inputs: { lifecycle: "in" },
    data: {},
  };
  for (
    const [expr, want] of [
      ["self.lifecycle", "item"],
      ["inputs.lifecycle", "in"],
      ["[1, 2].map(lifecycle, lifecycle * 2)", [2, 4]],
      ["cel.bind(lifecycle, 3, lifecycle + 1)", 4],
      ["[{'lifecycle': 'a'}].map(x, x.lifecycle)", ["a"]],
    ] as const
  ) {
    assertEquals(evaluator.evaluate(expr, ctx), want, expr);
  }
});

Deno.test("data.lifecycleState: a record in a state the lifecycle no longer has is lifecycle_changed, as the gate refuses it", async () => {
  await withWorld(async (w) => {
    await writeLifecycleRecord(
      {
        repo: w.dataRepo,
        type: w.change.type,
        modelId: w.change.id,
        behaviorName: "change",
      },
      {
        state: "retired",
        previousState: "draft",
        method: "plan",
        lifecycleOwner: w.change.type.normalized,
        transitionedAt: "2026-12-12T00:00:00.000Z",
      },
    );
    for (const [label, ctx] of Object.entries(await contexts(w))) {
      const error = await assertRejects(
        () => evaluator.evaluateAsync("data.lifecycleState('change')", ctx),
        InvalidExpressionError,
      );
      assertStringIncludes(error.message, "no longer has", label);
      assertEquals(
        (error.cause as { code?: string } | undefined)?.code,
        "lifecycle_changed",
        label,
      );
    }
  });
});

Deno.test("data.lifecycleState: a behavior whose type is not loaded is an error naming the type, never null", async () => {
  await withWorld(async (w) => {
    const missing = ModelType.create(
      `@test/not-installed-${crypto.randomUUID().slice(0, 8)}`,
    );
    await w.defRepo.save(missing, Definition.create({ name: "orphan" }));
    for (const [label, ctx] of Object.entries(await contexts(w))) {
      const error = await assertRejects(
        () => evaluator.evaluateAsync("data.lifecycleState('orphan')", ctx),
        InvalidExpressionError,
      );
      assertStringIncludes(error.message, missing.normalized, label);
      assertStringIncludes(error.message, '"orphan"', label);
    }
  });
});
