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
import { ensureDir } from "@std/fs";
import { join } from "@std/path";
import { z } from "zod";
import { CatalogStore } from "../../infrastructure/persistence/catalog_store.ts";
import { withMockedEnv } from "../../infrastructure/persistence/path_test_helpers.ts";
import { FileSystemUnifiedDataRepository } from "../../infrastructure/persistence/unified_data_repository.ts";
import { DataQueryService } from "../../domain/data/data_query_service.ts";
import { Definition } from "../../domain/definitions/definition.ts";
import {
  LIFECYCLE_ERROR_CODES,
  type LifecycleDefinition,
} from "../../domain/models/lifecycle.ts";
import { LIFECYCLE_TYPE_UNLOADED_CODE } from "../../domain/expressions/lifecycle_namespace.ts";
import type { ModelDefinition } from "../../domain/models/model.ts";
import {
  writeLifecycleIntent,
  writeLifecycleRecord,
} from "../../domain/models/lifecycle_store.ts";
import { modelRegistry } from "../../domain/models/model.ts";
import { ModelType } from "../../domain/models/model_type.ts";
import {
  type BehaviorLifecycleState,
  createLifecycleStatesDeps,
  type LifecycleStatesDefinition,
  type LifecycleStatesDeps,
  lookUpLifecycleStates,
} from "./lifecycle_states.ts";

const LIFECYCLE: LifecycleDefinition = {
  states: ["draft", "review", "done"],
  initial: "draft",
  final: ["done"],
  transitions: {
    submit: { from: ["draft"], to: "review" },
    finish: { from: ["review"], to: "done" },
  },
};

/** the move withWorld's lost intents name */
const PENDING = {
  method: "finish",
  from: "review",
  to: "done",
  startedAt: "2026-12-14T00:00:00.000Z",
};

function newType(label: string): ModelType {
  return ModelType.create(
    `@test/state-${label}-${crypto.randomUUID().slice(0, 8)}`,
  );
}

function register(type: ModelType, lifecycle?: LifecycleDefinition): void {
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
      ...(lifecycle ? { lifecycle } : {}),
    }));
}

interface World {
  states(
    states: string[],
    adopt?: boolean,
    mayAdopt?: (name: string) => boolean,
  ): Promise<Record<string, BehaviorLifecycleState>>;
  adopted: string[];
  /** the d-* behaviors' states with adopt, every definition auto-created */
  adoptForAuto(
    states: string[],
  ): Promise<{ adopting: unknown[]; leftOut?: number }>;
}

/** every state class in one repo; ids are mapped back to names */
async function withWorld(fn: (w: World) => Promise<void>): Promise<void> {
  const repoDir = await Deno.makeTempDir({ prefix: "swamp-state-search-" });
  const own = newType("own");
  const plain = newType("plain");
  const attached = newType("attached");
  const refused = newType("refused");
  const adopting = newType("adopt");
  const adopted: string[] = [];
  register(own, LIFECYCLE);
  register(plain);
  register(attached);
  register(refused);
  register(adopting, {
    ...LIFECYCLE,
    adopt: (context) => {
      adopted.push(context.behavior.name);
      if (context.behavior.name === "d-adopted") return "review";
      if (context.behavior.name === "d-broken") throw new Error("no access");
      return undefined;
    },
  });
  modelRegistry.recordLifecycleAttachment(attached, {
    sourcePath: "/ext/select.ts",
    owner: "@test/select",
    lifecycle: LIFECYCLE,
    select: { name: "sel-*" },
  });
  modelRegistry.recordLifecycleAttachment(refused, {
    sourcePath: "/ext/bad.ts",
    owner: "@test/bad",
    lifecycle: LIFECYCLE,
    refusal: "it is invalid",
  });
  const catalog = new CatalogStore(join(repoDir, "_catalog.db"));
  try {
    await ensureDir(join(repoDir, ".swamp", "data"));
    const dataRepo = new FileSystemUnifiedDataRepository(
      repoDir,
      undefined,
      catalog,
    );
    const definitions: LifecycleStatesDefinition[] = [];
    const add = (type: ModelType, name: string) => {
      const d = Definition.create({ name });
      definitions.push({ id: d.id, name, type: type.normalized, tags: {} });
      return { repo: dataRepo, type, modelId: d.id, behaviorName: d.name };
    };
    const record = (
      key: ReturnType<typeof add>,
      state: string,
      owner: string,
      runId?: string,
    ) =>
      writeLifecycleRecord(key, {
        state,
        previousState: "draft",
        method: "submit",
        lifecycleOwner: owner,
        transitionedAt: "2026-12-14T00:00:00.000Z",
        ...(runId ? { runId } : {}),
      });
    const intent = (key: ReturnType<typeof add>, runId: string) =>
      writeLifecycleIntent(key, {
        runId,
        method: "finish",
        from: "review",
        to: "done",
        startedAt: "2026-12-14T00:00:00.000Z",
        settled: false,
      });

    await record(add(own, "a-review"), "review", own.normalized);
    add(own, "a-norecord");
    await record(add(own, "a-owner"), "review", "@test/someone-else");
    await record(add(own, "a-gone"), "gone", own.normalized);
    const lost = add(own, "a-lost");
    await record(lost, "review", own.normalized, "run-1");
    await intent(lost, "run-2");
    const answered = add(own, "a-answered");
    await record(answered, "review", own.normalized, "run-3");
    await intent(answered, "run-3");
    await intent(add(own, "a-firstlost"), "run-4");
    const p = add(plain, "p-plain");
    await record(p, "review", plain.normalized);
    add(attached, "sel-1");
    await record(add(attached, "other-1"), "review", "@test/select");
    add(attached, "other-2");
    add(refused, "c-refused");
    add(adopting, "d-adopted");
    add(adopting, "d-broken");
    add(adopting, "d-none");

    const deps = createLifecycleStatesDeps(
      new DataQueryService(catalog, dataRepo),
      dataRepo,
    );
    await fn({
      adopted,
      states: async (states, adopt, mayAdopt) => {
        const found = await lookUpLifecycleStates(deps, definitions, {
          states,
          ...(adopt === undefined ? {} : { adopt }),
          ...(mayAdopt ? { mayAdopt: (d) => mayAdopt(d.name) } : {}),
        });
        return Object.fromEntries(
          [...found.states].map(([d, state]) => [d.name, state]),
        );
      },
      adoptForAuto: async (states) => {
        const found = await lookUpLifecycleStates(
          deps,
          definitions.map((d) => ({ ...d, autoCreated: true as const })),
          { states, adopt: true, mayAdopt: () => true },
        );
        return {
          adopting: [...found.states]
            .filter(([d]) => d.name.startsWith("d-"))
            .map(([d, state]) => [d.name, state]),
          leftOut: found.adoptLeftOut,
        };
      },
    });
  } finally {
    for (const type of [own, plain, attached, refused, adopting]) {
      modelRegistry.removeLifecycleAttachments(type);
      modelRegistry.invalidateType(type);
    }
    catalog.close();
    await Deno.remove(repoDir, { recursive: true }).catch((error) => {
      if (Deno.build.os !== "windows") throw error;
    });
  }
}

Deno.test("lookUpLifecycleStates: a recorded state matches, and an answered intent is not lost", async () => {
  await withWorld(async (w) => {
    assertEquals(await w.states(["review"]), {
      "a-review": { state: "review" },
      "a-answered": { state: "review" },
    });
  });
});

Deno.test("lookUpLifecycleStates: a behavior with no record is in initial, marked, including an attached lifecycle that selects it", async () => {
  await withWorld(async (w) => {
    assertEquals(await w.states(["draft"]), {
      "a-norecord": { state: "draft", noRecord: true },
      "sel-1": { state: "draft", noRecord: true },
      "d-adopted": { state: "draft", noRecord: true },
      "d-broken": { state: "draft", noRecord: true },
      "d-none": { state: "draft", noRecord: true },
    });
  });
});

Deno.test("lookUpLifecycleStates: unknown carries each reason, and a lifecycle-less behavior never matches", async () => {
  await withWorld(async (w) => {
    assertEquals(await w.states(["unknown"]), {
      "a-owner": { state: null, reason: "lifecycle_changed" },
      "a-gone": { state: null, reason: "lifecycle_changed" },
      "a-lost": {
        state: null,
        reason: "lifecycle_transition_lost",
        pending: PENDING,
      },
      "a-firstlost": {
        state: null,
        reason: "lifecycle_transition_lost",
        pending: PENDING,
      },
      "other-1": { state: null, reason: "lifecycle_not_selected" },
      "c-refused": { state: null, reason: "lifecycle_invalid" },
    });
  });
});

Deno.test("lookUpLifecycleStates: with adopt, adopt gives a behavior with no record its state, and a failing adopt is unknown", async () => {
  await withWorld(async (w) => {
    assertEquals(await w.states(["review", "draft", "unknown"], true), {
      "a-review": { state: "review" },
      "a-answered": { state: "review" },
      "a-norecord": { state: "draft", noRecord: true },
      "a-owner": { state: null, reason: "lifecycle_changed" },
      "a-gone": { state: null, reason: "lifecycle_changed" },
      "a-lost": {
        state: null,
        reason: "lifecycle_transition_lost",
        pending: PENDING,
      },
      "a-firstlost": {
        state: null,
        reason: "lifecycle_transition_lost",
        pending: PENDING,
      },
      "sel-1": { state: "draft", noRecord: true },
      "other-1": { state: null, reason: "lifecycle_not_selected" },
      "c-refused": { state: null, reason: "lifecycle_invalid" },
      "d-adopted": { state: "review", noRecord: true },
      "d-broken": { state: null, reason: "lifecycle_invalid" },
      "d-none": { state: "draft", noRecord: true },
    });
  });
});

Deno.test("lookUpLifecycleStates: with adopt, a behavior mayAdopt refuses keeps its initial state marked adopt_not_permitted, and its adopt never runs", async () => {
  await withWorld(async (w) => {
    const found = await w.states(
      ["review", "draft"],
      true,
      (name) => name !== "d-adopted",
    );
    assertEquals(found["d-adopted"], {
      state: "draft",
      noRecord: true,
      reason: "adopt_not_permitted",
    });
    assertEquals(found["d-none"], { state: "draft", noRecord: true });
    assertEquals(w.adopted.includes("d-adopted"), false);
    assertEquals(w.adopted.includes("d-none"), true);
  });
});

Deno.test("lookUpLifecycleStates: mayAdopt allowing a behavior lets adopt give its state", async () => {
  await withWorld(async (w) => {
    const found = await w.states(["review"], true, () => true);
    assertEquals(found["d-adopted"], { state: "review", noRecord: true });
  });
});

Deno.test("lookUpLifecycleStates: without adopt, mayAdopt changes nothing and no adopt runs", async () => {
  await withWorld(async (w) => {
    const found = await w.states(["draft"], false, () => false);
    assertEquals(found["d-adopted"], { state: "draft", noRecord: true });
    assertEquals(found["a-norecord"], { state: "draft", noRecord: true });
    assertEquals(w.adopted, []);
  });
});

Deno.test("lookUpLifecycleStates: a state no behavior is in matches nothing", async () => {
  await withWorld(async (w) => {
    assertEquals(await w.states(["done"]), {});
  });
});

/** a good type with no records, and a type whose extension fails to load */
function brokenAndGood(): {
  deps: LifecycleStatesDeps;
  definitions: LifecycleStatesDefinition[];
} {
  const good = newType("good");
  const broken = newType("broken");
  return {
    deps: {
      bearingTypes: () => ({
        bearing: new Set([good.normalized]),
        unverified: new Set([broken.normalized]),
      }),
      typeDefinition: (type) =>
        type === broken.normalized
          ? Promise.reject(new Error("the extension bundle does not load"))
          : Promise.resolve(
            { type: good, lifecycle: LIFECYCLE } as unknown as ModelDefinition,
          ),
      queryLatest: () => Promise.resolve([]),
      adoptState: () => {
        throw new Error("not asked");
      },
    },
    definitions: [
      { id: "g1", name: "good-1", type: good.normalized, tags: {} },
      { id: "b1", name: "broken-1", type: broken.normalized, tags: {} },
    ],
  };
}

Deno.test("lookUpLifecycleStates: a type that fails to load leaves its behaviors unknown as lifecycle_type_unloaded, and the rest still resolve", async () => {
  const { deps, definitions } = brokenAndGood();
  const withUnknown = await lookUpLifecycleStates(deps, definitions, {
    states: ["draft", "unknown"],
  });
  const byId = [...withUnknown.states].map(([d, state]) => [d.id, state]);
  assertEquals(Object.fromEntries(byId), {
    g1: { state: "draft", noRecord: true },
    b1: { state: null, reason: LIFECYCLE_TYPE_UNLOADED_CODE },
  });
  const named = await lookUpLifecycleStates(deps, definitions, {
    states: ["draft"],
  });
  assertEquals([...named.states.keys()].map((d) => d.id), ["g1"]);
});

Deno.test("lookUpLifecycleStates: a requested state no lifecycle declares is reported, and none is while a type failed to load", async () => {
  const { deps, definitions } = brokenAndGood();
  const good = definitions.filter((d) => d.id === "g1");
  const found = await lookUpLifecycleStates(deps, good, {
    states: ["draft", "bogus", "unknown"],
  });
  assertEquals(found.undeclared, ["bogus"]);
  const withBroken = await lookUpLifecycleStates(deps, definitions, {
    states: ["bogus"],
  });
  assertEquals(withBroken.undeclared, []);
});

Deno.test("lookUpLifecycleStates: every unknown reason is a lifecycle error code the gate gives", async () => {
  await withWorld(async (w) => {
    const codes = new Set<string>([
      ...Object.values(LIFECYCLE_ERROR_CODES),
      LIFECYCLE_TYPE_UNLOADED_CODE,
    ]);
    const reasons = Object.values(await w.states(["unknown"])).map((s) =>
      s.reason
    );
    assertEquals(reasons.length > 0, true);
    for (const reason of reasons) {
      assertEquals(codes.has(reason ?? ""), true, `${reason}`);
    }
  });
});

Deno.test("lookUpLifecycleStates: a state an attached lifecycle declares is not undeclared when two attachments select different behaviors", async () => {
  const type = newType("two-attached");
  register(type);
  const other: LifecycleDefinition = {
    states: ["open", "closed"],
    initial: "open",
    final: ["closed"],
    transitions: { submit: { from: ["open"], to: "closed" } },
  };
  modelRegistry.recordLifecycleAttachment(type, {
    sourcePath: "/ext/a.ts",
    owner: "@test/a",
    lifecycle: LIFECYCLE,
    select: { name: "a-*" },
  });
  modelRegistry.recordLifecycleAttachment(type, {
    sourcePath: "/ext/b.ts",
    owner: "@test/b",
    lifecycle: other,
    select: { name: "b-*" },
  });
  try {
    const deps: LifecycleStatesDeps = {
      bearingTypes: () => ({
        bearing: new Set([type.normalized]),
        unverified: new Set(),
      }),
      typeDefinition: () => Promise.resolve(modelRegistry.get(type)),
      queryLatest: () => Promise.resolve([]),
      adoptState: () => {
        throw new Error("not asked");
      },
    };
    const definitions: LifecycleStatesDefinition[] = [
      { id: "a1", name: "a-1", type: type.normalized, tags: {} },
      { id: "b1", name: "b-1", type: type.normalized, tags: {} },
    ];
    const found = await lookUpLifecycleStates(deps, definitions, {
      states: ["review", "closed", "bogus"],
    });
    assertEquals(found.undeclared, ["bogus"]);
  } finally {
    modelRegistry.removeLifecycleAttachments(type);
    modelRegistry.invalidateType(type);
  }
});

Deno.test("lookUpLifecycleStates: undeclared states speak for every behavior given, not only the candidates a query kept", async () => {
  const { deps, definitions } = brokenAndGood();
  const good = definitions.filter((d) => d.id === "g1");
  const narrowed = await lookUpLifecycleStates(deps, [], {
    states: ["review"],
    allDefinitions: good,
  });
  assertEquals(narrowed.undeclared, []);
  assertEquals(narrowed.states.size, 0);
});

Deno.test("lookUpLifecycleStates: with adopt, an auto-created behavior keeps its initial state, its adopt never runs, and it is counted", async () => {
  await withWorld(async (w) => {
    assertEquals(await w.adoptForAuto(["review", "draft", "unknown"]), {
      adopting: ["d-adopted", "d-broken", "d-none"].map((name) => [
        name,
        { state: "draft", noRecord: true },
      ]),
      leftOut: 3,
    });
    assertEquals(w.adopted, []);
  });
});
