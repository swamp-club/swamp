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
import type { LifecycleDefinition } from "../../domain/models/lifecycle.ts";
import { modelRegistry } from "../../domain/models/model.ts";
import { ModelType } from "../../domain/models/model_type.ts";
import { withMockedEnv } from "../../infrastructure/persistence/path_test_helpers.ts";
import { collect } from "../testing.ts";
import { createLibSwampContext } from "../context.ts";
import { lookUpLifecycleStates } from "./lifecycle_states.ts";
import {
  filterModelSearchItems,
  modelSearch,
  type ModelSearchDeps,
  type ModelSearchEvent,
  type ModelSearchItem,
  type ModelSearchStateItem,
} from "./search.ts";

const DEFAULT_RESULTS = [
  {
    definition: { id: "def-1", name: "my-ec2" },
    type: { normalized: "aws/ec2-instance" },
  },
  {
    definition: { id: "def-2", name: "my-bucket" },
    type: { normalized: "aws/s3-bucket" },
  },
];

const RESULTS_WITH_INTERNAL = [
  ...DEFAULT_RESULTS,
  {
    definition: { id: "def-3", name: "server-token-1" },
    type: { normalized: "swamp/server-token" },
  },
  {
    definition: { id: "def-4", name: "grant-1" },
    type: { normalized: "swamp/grant" },
  },
];

const INTERNAL_TYPES = new Set(["swamp/server-token", "swamp/grant"]);

function makeDeps(
  overrides: Partial<ModelSearchDeps> = {},
): ModelSearchDeps {
  return {
    findAllGlobal: () => Promise.resolve(DEFAULT_RESULTS),
    ...overrides,
  };
}

Deno.test("modelSearch: returns all models with no query", async () => {
  const deps = makeDeps();
  const events = await collect<ModelSearchEvent>(
    modelSearch(createLibSwampContext(), deps, {}),
  );

  assertEquals(events.length, 2);
  assertEquals(events[0], { kind: "resolving" });
  const completed = events[1] as Extract<
    ModelSearchEvent,
    { kind: "completed" }
  >;
  assertEquals(completed.kind, "completed");
  assertEquals(completed.data.query, "");
  assertEquals(completed.data.results.length, 2);
  assertEquals(completed.data.results[0].id, "def-1");
  assertEquals(completed.data.results[0].name, "my-ec2");
  assertEquals(completed.data.results[0].type, "aws/ec2-instance");
});

Deno.test("modelSearch: filters results by its query", async () => {
  const deps = makeDeps();
  const events = await collect<ModelSearchEvent>(
    modelSearch(createLibSwampContext(), deps, { query: "ec2" }),
  );

  assertEquals(events.length, 2);
  const completed = events[1] as Extract<
    ModelSearchEvent,
    { kind: "completed" }
  >;
  assertEquals(completed.data.query, "ec2");
  assertEquals(completed.data.results.map((r) => r.name), ["my-ec2"]);
});

Deno.test("modelSearch: returns empty results when no models exist", async () => {
  const deps = makeDeps({
    findAllGlobal: () => Promise.resolve([]),
  });
  const events = await collect<ModelSearchEvent>(
    modelSearch(createLibSwampContext(), deps, { query: "foo" }),
  );

  assertEquals(events.length, 2);
  const completed = events[1] as Extract<
    ModelSearchEvent,
    { kind: "completed" }
  >;
  assertEquals(completed.data.results.length, 0);
});

Deno.test("modelSearch: excludes internal types by default", async () => {
  const deps = makeDeps({
    findAllGlobal: () => Promise.resolve(RESULTS_WITH_INTERNAL),
    isInternalType: (type: string) => INTERNAL_TYPES.has(type),
  });
  const events = await collect<ModelSearchEvent>(
    modelSearch(createLibSwampContext(), deps, {}),
  );

  const completed = events[1] as Extract<
    ModelSearchEvent,
    { kind: "completed" }
  >;
  assertEquals(completed.data.results.length, 2);
  assertEquals(completed.data.results[0].name, "my-ec2");
  assertEquals(completed.data.results[1].name, "my-bucket");
});

Deno.test("modelSearch: includes internal types when includeInternal is true", async () => {
  const deps = makeDeps({
    findAllGlobal: () => Promise.resolve(RESULTS_WITH_INTERNAL),
    isInternalType: (type: string) => INTERNAL_TYPES.has(type),
  });
  const events = await collect<ModelSearchEvent>(
    modelSearch(createLibSwampContext(), deps, { includeInternal: true }),
  );

  const completed = events[1] as Extract<
    ModelSearchEvent,
    { kind: "completed" }
  >;
  assertEquals(completed.data.results.length, 4);
});

Deno.test("modelSearch: returns all when isInternalType dep is not provided", async () => {
  const deps = makeDeps({
    findAllGlobal: () => Promise.resolve(RESULTS_WITH_INTERNAL),
  });
  const events = await collect<ModelSearchEvent>(
    modelSearch(createLibSwampContext(), deps, {}),
  );

  const completed = events[1] as Extract<
    ModelSearchEvent,
    { kind: "completed" }
  >;
  assertEquals(completed.data.results.length, 4);
});

function completedData(events: ModelSearchEvent[]) {
  const completed = events.find((e) => e.kind === "completed") as Extract<
    ModelSearchEvent,
    { kind: "completed" }
  >;
  return completed.data;
}

const DESCRIBED_RESULTS: Awaited<
  ReturnType<ModelSearchDeps["findAllGlobal"]>
> = [
  {
    definition: {
      id: "def-1",
      name: "prod-web-1",
      description: "Serves the storefront",
      tags: { env: "prod", team: "Platform" },
    },
    type: { normalized: "@swamp/aws/ec2" },
  },
  {
    definition: {
      id: "def-2",
      name: "prod-db",
      tags: { env: "prod" },
    },
    type: { normalized: "@swamp/aws/rds" },
  },
  {
    definition: { id: "def-3", name: "web-staging", tags: { env: "staging" } },
    type: { normalized: "command/shell" },
  },
];

async function searchNames(
  query: string,
  overrides: Partial<ModelSearchDeps> = {},
): Promise<string[]> {
  const deps = makeDeps({
    findAllGlobal: () => Promise.resolve(DESCRIBED_RESULTS),
    ...overrides,
  });
  const data = completedData(
    await collect<ModelSearchEvent>(
      modelSearch(createLibSwampContext(), deps, { query }),
    ),
  );
  return data.results.map((r) => r.name);
}

Deno.test("modelSearch: splits the query into terms that must all match", async () => {
  assertEquals(await searchNames("prod web"), ["prod-web-1"]);
  assertEquals(await searchNames("web prod"), ["prod-web-1"]);
  assertEquals(await searchNames("web"), ["prod-web-1", "web-staging"]);
});

Deno.test("modelSearch: matches descriptions and tag values", async () => {
  assertEquals(await searchNames("storefront"), ["prod-web-1"]);
  assertEquals(await searchNames("platform"), ["prod-web-1"]);
  assertEquals(await searchNames("staging"), ["web-staging"]);
});

Deno.test("modelSearch: type: filters by type and every type under it", async () => {
  assertEquals(await searchNames("type:@swamp/aws"), ["prod-web-1", "prod-db"]);
  assertEquals(await searchNames("type:@swamp/aws/rds"), ["prod-db"]);
  assertEquals(await searchNames("type:@swamp/aw"), []);
});

Deno.test("modelSearch: tag: filters by key, or by key and value", async () => {
  assertEquals(await searchNames("tag:team"), ["prod-web-1"]);
  assertEquals(await searchNames("tag:env=prod"), ["prod-web-1", "prod-db"]);
  assertEquals(await searchNames("tag:env=prod db"), ["prod-db"]);
});

Deno.test("modelSearch: a filter prefix is not matched as literal text", async () => {
  const deps = {
    findAllGlobal: () =>
      Promise.resolve([{
        definition: { id: "def-9", name: "type:aws-notes" },
        type: { normalized: "command/shell" },
      }]),
  };
  assertEquals(await searchNames("type:aws", deps), []);
  assertEquals(await searchNames('"type:aws"', deps), ["type:aws-notes"]);
});

Deno.test("modelSearch: workspace: matches the current repo's registered name", async () => {
  const currentWorkspace = () =>
    Promise.resolve({ name: "Infra", folder: "/repos/infra" });
  assertEquals(
    await searchNames("workspace:infra", { currentWorkspace }),
    ["prod-web-1", "prod-db", "web-staging"],
  );
  assertEquals(await searchNames("workspace:other", { currentWorkspace }), []);
});

Deno.test("modelSearch: workspace: matches nothing when the repo is not registered", async () => {
  const currentWorkspace = () => Promise.resolve(undefined);
  assertEquals(await searchNames("workspace:infra", { currentWorkspace }), []);
  assertEquals(await searchNames("workspace:infra"), []);
});

Deno.test("modelSearch: a failed workspace lookup reads as unregistered and never fails the search", async () => {
  const currentWorkspace = () => Promise.reject(new Error("registry broken"));
  assertEquals(await searchNames("web", { currentWorkspace }), [
    "prod-web-1",
    "web-staging",
  ]);
  assertEquals(await searchNames("workspace:infra", { currentWorkspace }), []);
});

Deno.test("modelSearch: results carry description, tags and the workspace name, never its folder", async () => {
  const deps = makeDeps({
    findAllGlobal: () => Promise.resolve(DESCRIBED_RESULTS),
    currentWorkspace: () =>
      Promise.resolve({ name: "infra", folder: "/repos/infra" }),
  });
  const data = completedData(
    await collect<ModelSearchEvent>(
      modelSearch(createLibSwampContext(), deps, { query: "prod-web" }),
    ),
  );
  assertEquals(data.results, [{
    id: "def-1",
    name: "prod-web-1",
    type: "@swamp/aws/ec2",
    description: "Serves the storefront",
    tags: { env: "prod", team: "Platform" },
    workspace: "infra",
  }]);
});

Deno.test("filterModelSearchItems: returns all items when the query is empty", () => {
  const items: ModelSearchItem[] = [
    { id: "id-1", name: "model-a", type: "swamp/echo" },
    { id: "id-2", name: "model-b", type: "swamp/echo" },
  ];
  assertEquals(filterModelSearchItems(items, "").length, 2);
  assertEquals(filterModelSearchItems(items, undefined).length, 2);
});

Deno.test("filterModelSearchItems: filters by name (case-insensitive)", () => {
  const items: ModelSearchItem[] = [
    { id: "id-1", name: "Production-Server", type: "swamp/echo" },
    { id: "id-2", name: "staging-server", type: "swamp/echo" },
    { id: "id-3", name: "dev-database", type: "swamp/echo" },
  ];
  assertEquals(
    filterModelSearchItems(items, "SERVER").map((i) => i.name),
    ["Production-Server", "staging-server"],
  );
});

Deno.test("filterModelSearchItems: filters by type", () => {
  const items: ModelSearchItem[] = [
    { id: "id-1", name: "model-a", type: "swamp/echo" },
    { id: "id-2", name: "model-b", type: "swamp/database" },
  ];
  assertEquals(
    filterModelSearchItems(items, "database").map((i) => i.name),
    ["model-b"],
  );
});

Deno.test("filterModelSearchItems: filters by id", () => {
  const items: ModelSearchItem[] = [
    {
      id: "550e8400-e29b-41d4-a716-446655440000",
      name: "model-a",
      type: "swamp/echo",
    },
    {
      id: "660e8400-e29b-41d4-a716-446655440001",
      name: "model-b",
      type: "swamp/echo",
    },
  ];
  assertEquals(
    filterModelSearchItems(items, "550e8400").map((i) => i.name),
    ["model-a"],
  );
});

Deno.test("filterModelSearchItems: returns an empty list when nothing matches", () => {
  const items: ModelSearchItem[] = [
    { id: "id-1", name: "model-a", type: "swamp/echo" },
  ];
  assertEquals(filterModelSearchItems(items, "nonexistent"), []);
  assertEquals(filterModelSearchItems([], "anything"), []);
});

Deno.test("filterModelSearchItems: a workspace filter holds for an item carrying that workspace", () => {
  const items: ModelSearchItem[] = [
    { id: "id-1", name: "model-a", type: "swamp/echo", workspace: "infra" },
    { id: "id-2", name: "model-b", type: "swamp/echo" },
  ];
  assertEquals(
    filterModelSearchItems(items, "workspace:INFRA").map((i) => i.name),
    ["model-a"],
  );
});

async function searchWarnings(
  input: { query?: string; scopeQuery?: string },
  overrides: Partial<ModelSearchDeps> = {},
) {
  const deps = makeDeps({
    findAllGlobal: () => Promise.resolve(DESCRIBED_RESULTS),
    currentWorkspace: () =>
      Promise.resolve({ name: "infra", folder: "/repos/infra" }),
    ...overrides,
  });
  return completedData(
    await collect<ModelSearchEvent>(
      modelSearch(createLibSwampContext(), deps, input),
    ),
  );
}

Deno.test("modelSearch: a workspace: filter naming another registered workspace warns", async () => {
  const data = await searchWarnings({ query: "workspace:apps" }, {
    registeredWorkspaceNames: () => Promise.resolve(["infra", "apps"]),
  });
  assertEquals(data.results, []);
  assertEquals(data.warnings, [{
    code: "workspace_not_searched",
    workspace: "apps",
    scope: "current_repo",
    currentWorkspace: "infra",
  }]);
});

Deno.test("modelSearch: an unknown workspace: name is suggested from the registry", async () => {
  const data = await searchWarnings({ query: "workspace:infar" }, {
    registeredWorkspaceNames: () => Promise.resolve(["infra", "apps"]),
  });
  assertEquals(data.warnings, [{
    code: "unknown_workspace",
    workspace: "infar",
    suggestion: "infra",
  }]);
});

Deno.test("modelSearch: without a registry lookup, as over serve, no name is called unknown", async () => {
  const data = await searchWarnings({ query: "workspace:infar" });
  assertEquals(data.warnings, [{
    code: "workspace_not_searched",
    workspace: "infar",
    scope: "current_repo",
    currentWorkspace: "infra",
  }]);
});

Deno.test("modelSearch: a registry lookup that throws never fails the search", async () => {
  const data = await searchWarnings({ query: "web" }, {
    registeredWorkspaceNames: () => Promise.reject(new Error("broken")),
  });
  assertEquals(data.results.map((r) => r.name), ["prod-web-1", "web-staging"]);
  assertEquals(data.warnings, []);
});

Deno.test("modelSearch: scopeQuery feeds warnings without filtering results", async () => {
  const data = await searchWarnings({ scopeQuery: "uses:x" });
  assertEquals(data.results.length, 3);
  assertEquals(data.warnings, [{
    code: "foreign_filter",
    term: "uses:x",
    prefix: "uses:",
    understoodBy: "workflow",
  }]);
});

Deno.test("modelSearch: without state, the lifecycle lookup is never called and rows carry no lifecycle", async () => {
  let called = 0;
  const events = await collect<ModelSearchEvent>(
    modelSearch(
      createLibSwampContext(),
      makeDeps({
        lifecycleStates: () => {
          called++;
          return Promise.resolve({ states: new Map(), undeclared: [] });
        },
      }),
      {},
    ),
  );
  const completed = events[1] as Extract<
    ModelSearchEvent,
    { kind: "completed" }
  >;
  assertEquals(called, 0);
  assertEquals(
    completed.data.results.map((r) => "lifecycle" in r),
    [false, false],
  );
});

Deno.test("modelSearch: with state, only behaviors the lookup returns are kept, each with its lifecycle", async () => {
  const asked: unknown[] = [];
  const events = await collect<ModelSearchEvent>(
    modelSearch(
      createLibSwampContext(),
      makeDeps({
        lifecycleStates: (definitions, input) => {
          const { allDefinitions, ...filter } = input;
          asked.push({
            ids: definitions.map((d) => d.id),
            input: filter,
            every: allDefinitions?.map((d) => d.id).length,
          });
          return Promise.resolve({
            states: new Map([[definitions[1], {
              state: "draft",
              noRecord: true as const,
            }]]),
            undeclared: [],
          });
        },
      }),
      { state: ["draft"], adopt: true },
    ),
  );
  const completed = events[1] as Extract<
    ModelSearchEvent,
    { kind: "completed" }
  >;
  assertEquals(asked, [{
    ids: ["def-1", "def-2"],
    input: { states: ["draft"], adopt: true },
    every: 2,
  }]);
  assertEquals(
    completed.data.results.map((
      r,
    ) => [r.id, (r as ModelSearchStateItem).lifecycle]),
    [
      ["def-2", { state: "draft", noRecord: true }],
    ],
  );
});

Deno.test("modelSearch: with state and a query, the lifecycle lookup sees only the query's matches", async () => {
  const asked: string[][] = [];
  await collect<ModelSearchEvent>(
    modelSearch(
      createLibSwampContext(),
      makeDeps({
        lifecycleStates: (definitions) => {
          asked.push(definitions.map((d) => d.id));
          return Promise.resolve({ states: new Map(), undeclared: [] });
        },
      }),
      { query: "my-bucket", state: ["draft"], adopt: true },
    ),
  );
  assertEquals(asked, [["def-2"]]);
});

Deno.test("modelSearch: with state, the picker's search, with no query but a scope query, looks up only the typed query's matches", async () => {
  const asked: string[][] = [];
  await collect<ModelSearchEvent>(
    modelSearch(
      createLibSwampContext(),
      makeDeps({
        lifecycleStates: (definitions) => {
          asked.push(definitions.map((d) => d.id));
          return Promise.resolve({ states: new Map(), undeclared: [] });
        },
      }),
      { scopeQuery: "my-bucket", state: ["draft"], adopt: true },
    ),
  );
  assertEquals(asked, [["def-2"]]);
});

Deno.test("modelSearch: with state, an undeclared requested state is a warning and the applied filter is carried", async () => {
  const events = await collect<ModelSearchEvent>(
    modelSearch(
      createLibSwampContext(),
      makeDeps({
        lifecycleStates: () =>
          Promise.resolve({ states: new Map(), undeclared: ["bogus"] }),
      }),
      { state: ["draft", "bogus"] },
    ),
  );
  const done = events.find((e) => e.kind === "completed");
  if (done?.kind !== "completed") throw new Error("no completed event");
  assertEquals(done.data.state, ["draft", "bogus"]);
  assertEquals(
    done.data.warnings?.filter((w) => w.code === "undeclared_lifecycle_state"),
    [{ code: "undeclared_lifecycle_state", state: "bogus" }],
  );
});

Deno.test("modelSearch: without state, the data carries no state and no lifecycle warning", async () => {
  const events = await collect<ModelSearchEvent>(
    modelSearch(createLibSwampContext(), makeDeps({}), {}),
  );
  const done = events.find((e) => e.kind === "completed");
  if (done?.kind !== "completed") throw new Error("no completed event");
  assertEquals(done.data.state, undefined);
  assertEquals(
    done.data.warnings?.some((w) => w.code === "undeclared_lifecycle_state"),
    false,
  );
});

/** a search by state through the real lookup, over behaviors with no record */
async function searchSharedId(
  behaviors: Array<{ name: string; type: ModelType }>,
  bearing: ModelType[],
  state: string[],
): Promise<Array<[string, string | null | undefined]>> {
  const events = await collect<ModelSearchEvent>(
    modelSearch(
      createLibSwampContext(),
      makeDeps({
        findAllGlobal: () =>
          Promise.resolve(behaviors.map(({ name, type }) => ({
            definition: { id: "shared-id", name },
            type: { normalized: type.normalized },
          }))),
        lifecycleStates: (definitions, input) =>
          lookUpLifecycleStates(
            {
              bearingTypes: () => ({
                bearing: new Set(bearing.map((t) => t.normalized)),
                unverified: new Set(),
              }),
              typeDefinition: (type) =>
                Promise.resolve(modelRegistry.get(type)),
              queryLatest: () => Promise.resolve([]),
              adoptState: () => Promise.reject(new Error("not asked")),
            },
            definitions,
            input,
          ),
      }),
      { state },
    ),
  );
  const done = events.find((e) => e.kind === "completed");
  if (done?.kind !== "completed") throw new Error("no completed event");
  return done.data.results.map((r) => [r.name, r.lifecycle?.state]);
}

function registerForSharedId(label: string, lifecycle?: LifecycleDefinition) {
  const type = ModelType.create(
    `@test/shared-${label}-${crypto.randomUUID().slice(0, 8)}`,
  );
  withMockedEnv({}, () =>
    modelRegistry.register({
      type,
      version: "2026.12.29.1",
      methods: {
        submit: {
          description: "Submit",
          arguments: z.object({}),
          execute: () => Promise.resolve({}),
        },
      },
      ...(lifecycle ? { lifecycle } : {}),
    }));
  return type;
}

function twoStates(initial: string, final: string): LifecycleDefinition {
  return {
    states: [initial, final],
    initial,
    final: [final],
    transitions: { submit: { from: [initial], to: final } },
  };
}

Deno.test("modelSearch: with state, a behavior without a lifecycle is not listed with the state of one of another type sharing its id", async () => {
  const withLifecycle = registerForSharedId("life", twoStates("draft", "done"));
  const plain = registerForSharedId("plain");
  try {
    assertEquals(
      await searchSharedId(
        [{ name: "original", type: withLifecycle }, {
          name: "copy",
          type: plain,
        }],
        [withLifecycle],
        ["draft"],
      ),
      [["original", "draft"]],
    );
  } finally {
    modelRegistry.invalidateType(withLifecycle);
    modelRegistry.invalidateType(plain);
  }
});

Deno.test("modelSearch: with state, copies of one type sharing an id each show the state of the lifecycle that selects them", async () => {
  const type = registerForSharedId("attached");
  for (
    const [prefix, lifecycle] of [
      ["a", twoStates("draft", "done")],
      ["b", twoStates("open", "closed")],
    ] as const
  ) {
    modelRegistry.recordLifecycleAttachment(type, {
      sourcePath: `/ext/${prefix}.ts`,
      owner: `@test/${prefix}`,
      lifecycle,
      select: { name: `${prefix}-*` },
    });
  }
  try {
    assertEquals(
      await searchSharedId(
        [{ name: "a-1", type }, { name: "b-1", type }],
        [type],
        ["draft", "open"],
      ),
      [["a-1", "draft"], ["b-1", "open"]],
    );
  } finally {
    modelRegistry.removeLifecycleAttachments(type);
    modelRegistry.invalidateType(type);
  }
});

const AUTO_RESULTS = [
  {
    definition: { id: "auto-1", name: "made-by-a-run" },
    type: { normalized: "aws/ec2-instance" },
  },
  {
    definition: { id: "auto-2", name: "token-made-by-a-run" },
    type: { normalized: "swamp/server-token" },
  },
];

async function searchWithAuto(
  input: Parameters<typeof modelSearch>[2],
  overrides: Partial<ModelSearchDeps> = {},
) {
  const scopes: string[] = [];
  const events = await collect<ModelSearchEvent>(
    modelSearch(
      createLibSwampContext(),
      makeDeps({
        findAutoDefinitions: (scope) => {
          scopes.push(scope);
          return Promise.resolve(AUTO_RESULTS);
        },
        autoTypesNotInstalled: () => {
          scopes.push("not-installed");
          return Promise.resolve(["test/gone"]);
        },
        isInternalType: (type) => INTERNAL_TYPES.has(type),
        ...overrides,
      }),
      input,
    ),
  );
  const done = events.find((e) => e.kind === "completed");
  if (done?.kind !== "completed") throw new Error("no completed event");
  return { data: done.data, scopes };
}

Deno.test("modelSearch: without state or includeAuto, no auto-definition is listed or looked for", async () => {
  const { data, scopes } = await searchWithAuto({});
  assertEquals(scopes, []);
  assertEquals(data.results.map((r) => r.id), ["def-1", "def-2"]);
  assertEquals("includesAuto" in data, false);
  assertEquals(data.results.some((r) => "autoCreated" in r), false);
});

Deno.test("modelSearch: includeAuto lists the auto-definitions of every type, marked, and the query filters them", async () => {
  const { data, scopes } = await searchWithAuto({
    includeAuto: true,
    query: "made-by",
  });
  assertEquals(scopes, ["all"]);
  assertEquals(data.includesAuto, true);
  assertEquals(data.results.map((r) => [r.id, r.autoCreated]), [
    ["auto-1", true],
  ]);
});

Deno.test("modelSearch: includeAuto lists an auto-definition of an internal type only with includeInternal", async () => {
  const { data } = await searchWithAuto({
    includeAuto: true,
    includeInternal: true,
    query: "made-by",
  });
  assertEquals(data.results.map((r) => r.id), ["auto-1", "auto-2"]);
});

Deno.test("modelSearch: with state, auto-definitions of types that may carry a lifecycle are looked up, and types not installed are named", async () => {
  const { data, scopes } = await searchWithAuto({ state: ["draft"] }, {
    lifecycleStates: (definitions, input) => {
      assertEquals(
        definitions.map((d) => [d.id, d.autoCreated]),
        [["def-1", undefined], ["def-2", undefined], ["auto-1", true]],
      );
      assertEquals(input.allDefinitions?.some((d) => d.id === "auto-1"), true);
      return Promise.resolve({
        states: new Map([[definitions[2], {
          state: "draft",
          noRecord: true as const,
        }]]),
        undeclared: [],
        adoptLeftOut: 1,
      });
    },
  });
  assertEquals(scopes.toSorted(), ["lifecycle", "not-installed"]);
  assertEquals(data.includesAuto, true);
  assertEquals(data.results.map((r) => [r.id, r.autoCreated]), [
    ["auto-1", true],
  ]);
  assertEquals(data.warnings, [
    { code: "adopt_left_out_auto", count: 1 },
    { code: "types_not_installed", types: ["test/gone"] },
  ]);
});
