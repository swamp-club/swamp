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
import { join } from "@std/path";
import { findModuleReferences } from "../scripts/unbarrel.ts";
import {
  assertPinnedSet,
  resolveImport,
  ROOT,
  staticImportClosure,
} from "./arch_fitness_helpers.ts";
import {
  type CommandRoute,
  ROOT_GLOBAL_OPTIONS,
  selectRoute,
} from "../src/cli/command_routes.ts";
import { ROOT_ROUTES } from "../src/cli/root_routes.ts";
import { DATA_ROUTES } from "../src/cli/commands/data_routes.ts";
import { WORKFLOW_ROUTES } from "../src/cli/commands/workflow_routes.ts";
import {
  BEHAVIOR_ROUTES,
  MODEL_METHOD_ROUTES,
  MODEL_ROUTES,
} from "../src/cli/commands/model_routes.ts";
import { EXTENSION_ROUTES } from "../src/cli/commands/extension_routes.ts";
import { VAULT_ROUTES } from "../src/cli/commands/vault_routes.ts";
import { DATASTORE_ROUTES } from "../src/cli/commands/datastore_routes.ts";
import {
  ACCESS_ROUTES,
  ACCESS_TOKEN_ROUTES,
} from "../src/cli/commands/access_routes.ts";
import {
  SERVE_HOST_GATED_ROUTES,
  SERVE_HOST_ROUTES,
  SERVE_ROUTES,
  SERVE_WORKSPACE_ROUTES,
  serveHostRoutes,
} from "../src/cli/commands/serve_routes.ts";
import { SERVE_VIA_HOST_GATE_VARIABLE } from "../src/domain/serve/serve_via_host_gate.ts";
import { withMockedEnv } from "../src/infrastructure/persistence/path_test_helpers.ts";
import {
  BEHAVIOR_GROUP_WORDS,
  METHOD_LEVEL_WORDS,
  MODEL_GROUP_WORD,
  MODEL_METHOD_WORD,
} from "../src/cli/behavior_twin.ts";
import { rewriteDirectTypeArgs } from "../src/cli/arg_rewriter.ts";
import { buildCommandTree, createRootCommand } from "../src/cli/mod.ts";
import { type AnyCommand, buildCliSchema } from "../src/cli/cli_schema.ts";
import { VERSION } from "../src/infrastructure/runtime/build_info.ts";
import type {
  RouteWorkerRequest,
  RouteWorkerResponse,
} from "./command_route_worker.ts";
import { startLoadedWorker } from "./graph_worker.ts";
import {
  completionOwners,
  completionValues,
  walkVisible,
} from "./command_completion_helpers.ts";

const ROUTE_TABLE = join(ROOT, "src", "cli", "root_routes.ts");

interface GroupTable {
  /** the command words from the root to the group */
  readonly path: readonly string[];
  readonly file: string;
  readonly routes: readonly CommandRoute[];
}

const GROUP_TABLES: readonly GroupTable[] = [
  {
    path: ["data"],
    file: "src/cli/commands/data_routes.ts",
    routes: DATA_ROUTES,
  },
  {
    path: ["workflow"],
    file: "src/cli/commands/workflow_routes.ts",
    routes: WORKFLOW_ROUTES,
  },
  {
    path: ["behavior"],
    file: "src/cli/commands/model_routes.ts",
    routes: BEHAVIOR_ROUTES,
  },
  {
    path: ["model"],
    file: "src/cli/commands/model_routes.ts",
    routes: MODEL_ROUTES,
  },
  {
    path: ["model", "method"],
    file: "src/cli/commands/model_routes.ts",
    routes: MODEL_METHOD_ROUTES,
  },
  {
    path: ["extension"],
    file: "src/cli/commands/extension_routes.ts",
    routes: EXTENSION_ROUTES,
  },
  {
    path: ["vault"],
    file: "src/cli/commands/vault_routes.ts",
    routes: VAULT_ROUTES,
  },
  {
    path: ["datastore"],
    file: "src/cli/commands/datastore_routes.ts",
    routes: DATASTORE_ROUTES,
  },
  {
    path: ["access"],
    file: "src/cli/commands/access_routes.ts",
    routes: ACCESS_ROUTES,
  },
  {
    path: ["access", "token"],
    file: "src/cli/commands/access_routes.ts",
    routes: ACCESS_TOKEN_ROUTES,
  },
  {
    path: ["serve"],
    file: "src/cli/commands/serve_routes.ts",
    routes: SERVE_ROUTES,
  },
  {
    path: ["serve", "host"],
    file: "src/cli/commands/serve_routes.ts",
    routes: SERVE_HOST_ROUTES,
  },
  {
    path: ["serve", "workspace"],
    file: "src/cli/commands/serve_routes.ts",
    routes: SERVE_WORKSPACE_ROUTES,
  },
];

// the tables a gate adds to: each holds with its gate set
const GATED_GROUP_TABLES: readonly (GroupTable & {
  readonly env: Record<string, string>;
})[] = [
  {
    path: ["serve", "host"],
    file: "src/cli/commands/serve_routes.ts",
    routes: serveHostRoutes((name) =>
      name === SERVE_VIA_HOST_GATE_VARIABLE ? "1" : undefined
    ),
    env: { [SERVE_VIA_HOST_GATE_VARIABLE]: "1" },
  },
];

// the tables without a gate hold with every gate off, whatever the shell exports
const GATE_OFF_ENV: Record<string, string | undefined> = {
  [SERVE_VIA_HOST_GATE_VARIABLE]: undefined,
};

function childrenOf(node: AnyCommand) {
  const visible = new Set(node.getCommands(false));
  return node.getCommands(true).map((command) => ({
    name: command.getName(),
    aliases: command.getAliases(),
    hidden: !visible.has(command),
  }));
}

function tableRows(routes: readonly CommandRoute[]) {
  return routes.map(({ name, aliases, hidden }) => ({
    name,
    aliases: [...aliases],
    hidden,
  }));
}

function resolvePath(root: AnyCommand, path: string[]): AnyCommand | undefined {
  let current: AnyCommand | undefined = root;
  for (const word of path) current = current?.getCommand(word, true);
  return current;
}

function schemaOf(node: AnyCommand, path: string[]): string {
  return JSON.stringify(
    buildCliSchema(node, VERSION, {
      stripGlobalOptions: path.length > 0,
      includeHidden: true,
    }),
  );
}

function commandPaths(root: AnyCommand): string[][] {
  const paths: string[][] = [];
  const visit = (command: AnyCommand, path: string[]) => {
    for (const child of command.getCommands(true)) {
      const childPath = [...path, child.getName()];
      paths.push(childPath);
      visit(child, childPath);
    }
  };
  visit(root, []);
  return paths;
}

Deno.test("command routes: each route's module is the file its load imports", async () => {
  const source = await Deno.readTextFile(ROUTE_TABLE);
  const imported = findModuleReferences(ROUTE_TABLE, source)
    .filter((reference) => reference.kind === "dynamic")
    .map((reference) => resolveImport(ROUTE_TABLE, reference.specifier));
  assertEquals(
    imported,
    ROOT_ROUTES.map((route) => route.module),
    "every row of src/cli/root_routes.ts needs exactly one literal import() " +
      "of the file its module field names",
  );
});

Deno.test("command routes: each group row's module is the file its load imports", async () => {
  const allTables = [...GROUP_TABLES, ...GATED_GROUP_TABLES];
  const files = [...new Set(allTables.map((table) => table.file))];
  for (const file of files) {
    const tables = allTables.filter((table) => table.file === file);
    const path = join(ROOT, file);
    const imported = findModuleReferences(path, await Deno.readTextFile(path))
      .filter((reference) => reference.kind === "dynamic")
      .map((reference) => resolveImport(path, reference.specifier));
    if (tables.length === 1) {
      assertEquals(
        imported,
        tables[0].routes.map((route) => route.module),
        `every row of ${file} needs exactly one literal import() of the file ` +
          "its module field names",
      );
      continue;
    }
    assertEquals(
      imported.length,
      new Set(imported).size,
      `${file} imports a module twice; define each shared row once`,
    );
    assertEquals(
      [...imported].sort(),
      [
        ...new Set(
          tables.flatMap((table) => table.routes.map((route) => route.module)),
        ),
      ].sort(),
      `every shared row of ${file} needs exactly one literal import() of ` +
        "the file its module field names",
    );
  }
});

// a module first imported inside withMockedEnv carries the mocked env into
// later tests, so every gated route is loaded once outside it
async function warmGatedModules(): Promise<void> {
  await buildCommandTree();
  for (const { routes } of GATED_GROUP_TABLES) {
    for (const route of routes) await route.load([]);
  }
}

Deno.test("command routes: each group's children in the full tree equal its table", async () => {
  await warmGatedModules();
  const tree = await withMockedEnv(GATE_OFF_ENV, () => buildCommandTree());
  for (const { path, file, routes } of GROUP_TABLES) {
    assertEquals(
      childrenOf(resolvePath(tree, [...path])!),
      tableRows(routes),
      `${file} must list every swamp ${path.join(" ")} subcommand in ` +
        "registration order with its aliases and hidden flag; an alias " +
        "missing from the table makes routing load the whole group",
    );
  }
});

Deno.test("command routes: with its gate set, each gated group's children in the full tree equal its table", async () => {
  await warmGatedModules();
  for (const { path, file, routes, env } of GATED_GROUP_TABLES) {
    const tree = await withMockedEnv(env, () => buildCommandTree());
    assertEquals(
      childrenOf(resolvePath(tree, [...path])!),
      tableRows(routes),
      `${file} must list every gated swamp ${path.join(" ")} subcommand`,
    );
  }
});

Deno.test("command routes: with its gate set, a gated subcommand path loads only that subcommand", async () => {
  await warmGatedModules();
  for (const { path, routes, env } of GATED_GROUP_TABLES) {
    for (const route of routes) {
      for (
        const args of [[...path, route.name], ["help", ...path, route.name]]
      ) {
        assertOnlyPathLoaded(
          await withMockedEnv(env, () => buildCommandTree(args)),
          [...path, route.name],
          `swamp ${args.join(" ")} should load only ${route.module}`,
        );
      }
    }
  }
});

function loadedChildren(tree: AnyCommand, path: readonly string[]) {
  return resolvePath(tree, [...path])?.getCommands(true).map((
    c: AnyCommand,
  ) => c.getName());
}

function assertOnlyPathLoaded(
  tree: AnyCommand,
  path: readonly string[],
  message: string,
): void {
  for (let depth = 1; depth < path.length; depth++) {
    assertEquals(
      loadedChildren(tree, path.slice(0, depth)),
      [path[depth]],
      message,
    );
  }
}

Deno.test("command routes: a subcommand path loads only that subcommand under its group", async () => {
  for (const { path, routes } of GROUP_TABLES) {
    for (const route of routes) {
      for (const word of [route.name, ...route.aliases]) {
        for (const args of [[...path, word], ["help", ...path, word]]) {
          assertOnlyPathLoaded(
            await buildCommandTree(args),
            [...path, route.name],
            `swamp ${args.join(" ")} should load only ${route.module}`,
          );
        }
      }
    }
  }
});

Deno.test("command routes: a direct-type model method run, once rewritten, loads only run", async () => {
  const args = rewriteDirectTypeArgs([
    "model",
    "@swamp/echo",
    "method",
    "run",
    "echo",
    "my-def",
  ]);
  assertOnlyPathLoaded(
    await buildCommandTree(args),
    ["model", "method", "run"],
    `swamp ${args.join(" ")} should load only model method run`,
  );
});

Deno.test("command routes: the behavior twin's word lists agree with the route tables", () => {
  const names = (routes: readonly CommandRoute[]) => routes.map((r) => r.name);
  assertEquals(
    names(MODEL_METHOD_ROUTES),
    [...METHOD_LEVEL_WORDS],
    "METHOD_LEVEL_WORDS in src/cli/behavior_twin.ts must name the model " +
      "method subcommands, in order",
  );
  const modelLevel = names(MODEL_ROUTES).filter((name) =>
    name !== MODEL_METHOD_WORD
  );
  assertEquals(
    modelLevel.filter((name) => METHOD_LEVEL_WORDS.includes(name)),
    [],
    "a method-level word must not also be a model subcommand",
  );
  assertEquals(
    [...names(BEHAVIOR_ROUTES)].sort(),
    [...modelLevel, ...METHOD_LEVEL_WORDS].sort(),
    "behavior must route the model subcommands and the method-level " +
      "subcommands, with no method level of its own",
  );
  assert(
    names(MODEL_ROUTES).includes(MODEL_METHOD_WORD),
    `${MODEL_METHOD_WORD} must be a model subcommand`,
  );
  const behaviorRoot = ROOT_ROUTES.find((r) => r.name === "behavior");
  assertEquals(
    behaviorRoot && [behaviorRoot.name, ...behaviorRoot.aliases],
    [...BEHAVIOR_GROUP_WORDS],
    "BEHAVIOR_GROUP_WORDS must be the behavior route's name and aliases",
  );
  assert(
    ROOT_ROUTES.some((r) => r.name === MODEL_GROUP_WORD),
    `${MODEL_GROUP_WORD} must be a root route`,
  );
});

Deno.test("command routes: the full tree's top-level commands equal the table", async () => {
  const tree = await buildCommandTree();
  const visible = new Set(tree.getCommands(false));
  const registered = tree.getCommands(true)
    .filter((command) => command.getName() !== "help")
    .map((command) => ({
      name: command.getName(),
      aliases: command.getAliases(),
      hidden: !visible.has(command),
      shortDescription: command.getShortDescription(),
      arguments: command.getArgsDefinition(),
    }));
  assertEquals(
    registered,
    ROOT_ROUTES.map((route) => ({
      name: route.name,
      aliases: [...route.aliases],
      hidden: route.hidden,
      shortDescription: route.shortDescription,
      arguments: route.arguments,
    })),
    "Root help prints each command from its row in src/cli/root_routes.ts " +
      "without loading it: when a top-level command's description, " +
      "arguments, aliases or visibility change, update its row to match",
  );
});

Deno.test("command routes: root help from the table prints what the full tree prints", async () => {
  // snapshot first: every later build re-parents the shared command instances
  const full = await buildCommandTree();
  const expected = {
    short: full.getHelp({ long: false }),
    long: full.getHelp({ long: true }),
    visible: full.getCommands(false).map((command) => command.getName()),
  };
  for (const args of [["--help"], ["-h"], []]) {
    const tree = await buildCommandTree(args);
    assertEquals(
      {
        short: tree.getHelp({ long: false }),
        long: tree.getHelp({ long: true }),
        visible: tree.getCommands(false).map((command) => command.getName()),
      },
      expected,
      `swamp ${args.join(" ")}`,
    );
  }
});

Deno.test("command routes: no command module is in the static import closure of main.ts or cli_main.ts", async () => {
  const startup = new Set([
    ...await staticImportClosure("main.ts"),
    ...await staticImportClosure("cli_main.ts"),
  ]);
  assertPinnedSet(
    [...startup].filter((path) => path.startsWith("src/cli/commands/")),
    ["src/cli/commands/help.ts"],
    "command modules in the static import closure of main.ts and cli_main.ts",
    "A command module imported statically from startup code loads its whole\n" +
      "graph on every invocation. Load it through its row in\n" +
      "src/cli/root_routes.ts, or move what startup needs out of\n" +
      "src/cli/commands/.",
  );
});

Deno.test("command routes: a serve subcommand path never reaches serve.ts statically", async () => {
  const serveModule = "src/cli/commands/serve.ts";
  const entries = [
    "src/cli/commands/serve_group.ts",
    ...SERVE_ROUTES.map((route) => route.module),
    "src/cli/commands/serve_host.ts",
    ...SERVE_HOST_ROUTES.map((route) => route.module),
    ...SERVE_HOST_GATED_ROUTES.map((route) => route.module),
  ];
  const reaching: string[] = [];
  for (const entry of entries) {
    if ((await staticImportClosure(entry)).has(serveModule)) {
      reaching.push(entry);
    }
  }
  assertPinnedSet(
    reaching,
    [],
    "serve group modules whose static import closure reaches serve.ts",
    "The serve group imports serve.ts only for bare swamp serve, so a\n" +
      "subcommand loads without the server. Move what the subcommand needs\n" +
      "from serve.ts into serve_options.ts or serve_startup_settings.ts.",
  );
});

Deno.test("command routes: the router's global options are the root's declared options", () => {
  const declared = createRootCommand(false).getOptions(true)
    .filter((option) => option.name !== "help" && option.name !== "version")
    .map((option) => ({
      flags: [...option.flags],
      takesValue: (option.args ?? []).length > 0,
    }));
  assertEquals(
    declared,
    ROOT_GLOBAL_OPTIONS.map(({ flags, takesValue }) => ({
      flags: [...flags],
      takesValue,
    })),
    "ROOT_GLOBAL_OPTIONS in src/cli/command_routes.ts must list the options " +
      "createRootCommand declares, with the same flags and arity",
  );
});

Deno.test("command routes: the tree built for a path has the full tree's schema at that path", async () => {
  // snapshot first: every later build re-parents the shared command instances
  const full = await buildCommandTree();
  const paths = commandPaths(full);
  assert(paths.length > 100, `only ${paths.length} command paths found`);
  const expected = new Map(
    paths.map((
      path,
    ) => [path.join(" "), schemaOf(resolvePath(full, path)!, path)]),
  );

  for (const path of paths) {
    for (const args of [path, ["help", ...path]]) {
      const node = resolvePath(await buildCommandTree(args), path);
      assert(
        node !== undefined,
        `${args.join(" ")}: ${path.join(" ")} missing`,
      );
      assertEquals(
        schemaOf(node, path),
        expected.get(path.join(" ")),
        `swamp ${args.join(" ")}`,
      );
    }
  }
});

/** every path the complete walk reaches, the empty one first, then route aliases */
function callbackPaths(full: AnyCommand): string[][] {
  const primary: string[][] = [[]];
  const visit = (command: AnyCommand, path: string[]) => {
    for (const child of command.getBaseCommands(false)) {
      const childPath = [...path, child.getName()];
      primary.push(childPath);
      visit(child, childPath);
    }
  };
  visit(full, []);
  const aliased = ROOT_ROUTES.flatMap((route) =>
    route.aliases.flatMap((alias) =>
      primary
        .filter((path) => path[0] === route.name)
        .map((path) => [alias, ...path.slice(1)])
    )
  );
  assert(primary.length > 100, `only ${primary.length} command paths found`);
  assert(aliased.length > 0, "no route alias reached");
  return [...primary, ...aliased];
}

Deno.test("command routes: a completion callback parses through completions complete on the tree built for it", async () => {
  const paths = callbackPaths(await buildCommandTree());
  for (const path of paths) {
    // an action no command completes yields nothing, so the parse prints nothing
    const args = ["completions", "complete", "no-such-action", ...path];
    const tree = (await buildCommandTree(args)).reset().noExit().throwErrors();
    try {
      await tree.parse(args);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new Error(`swamp ${args.join(" ")}: ${reason}`, { cause: error });
    }
  }
});

Deno.test("command routes: a completion callback's tree resolves each completion from the same command, to the same values, as the full tree", async () => {
  // snapshot first: every later build re-parents the shared command instances
  const full = await buildCommandTree();
  const paths = callbackPaths(full);
  const parentOf = (root: AnyCommand, path: string[]) =>
    path.length === 0 ? undefined : walkVisible(root, path.slice(0, -1));
  const expected = new Map<string, unknown>();
  for (const path of paths) {
    const node = walkVisible(full, path)!;
    expected.set(path.join(" "), {
      owners: completionOwners(node),
      values: await completionValues(node, parentOf(full, path)),
    });
  }

  for (const path of paths) {
    const args = ["completions", "complete", "action", ...path];
    const selection = selectRoute(ROOT_ROUTES, args);
    assert(
      selection.kind === "routes" && selection.routes.length <= 2,
      `swamp ${args.join(" ")} loads the full tree`,
    );
    const tree = await buildCommandTree(args);
    const node = walkVisible(tree, path);
    assert(node !== undefined, `swamp ${args.join(" ")}: path missing`);
    assertEquals(
      {
        owners: completionOwners(node),
        values: await completionValues(node, parentOf(tree, path)),
      },
      expected.get(path.join(" ")),
      `swamp ${args.join(" ")}`,
    );
  }

  for (const route of ROOT_ROUTES.filter((r) => r.hidden)) {
    assertEquals(
      selectRoute(ROOT_ROUTES, [
        "completions",
        "complete",
        "action",
        route.name,
      ]),
      { kind: "all" },
      `a callback naming hidden ${route.name} keeps the full tree`,
    );
  }
});

Deno.test("command routes: a completion callback naming a hidden command is refused with the full tree's listing", async () => {
  // snapshot first: every later build re-parents the shared command instances
  const full = await buildCommandTree();
  const hiddenPaths: string[][] = [];
  const visit = (command: AnyCommand, path: string[]) => {
    const visible = new Set(command.getBaseCommands(false));
    for (const child of command.getBaseCommands(true)) {
      const childPath = [...path, child.getName()];
      if (visible.has(child)) visit(child, childPath);
      else hiddenPaths.push(childPath);
    }
  };
  visit(full, []);
  assert(hiddenPaths.length > 0, "no hidden command found");
  // Cliffy's refusal lists the visible commands beside the hidden one
  const listing = (node: AnyCommand) =>
    node.getCommands(false).map((c) => c.getName());
  const expected = new Map(
    hiddenPaths.map((path) => [
      path.join(" "),
      listing(walkVisible(full, path.slice(0, -1))!),
    ]),
  );

  for (const path of hiddenPaths) {
    const args = ["completions", "complete", "action", ...path];
    if (selectRoute(ROOT_ROUTES, args).kind === "all") continue;
    const parent = walkVisible(await buildCommandTree(args), path.slice(0, -1));
    assert(parent !== undefined, `swamp ${args.join(" ")}: parent missing`);
    assertEquals(
      listing(parent),
      expected.get(path.join(" ")),
      `swamp ${args.join(" ")}`,
    );
  }
});

// a worker that exits or stalls without answering would otherwise hold the
// test, and with it the whole run, until an outer cap with no route named
const WORKER_DEADLINE_MS = 120_000;
// the request loads command modules after the worker starts, and only reads,
// so a stalled one is asked again of a fresh worker
const WORKER_ATTEMPTS = 3;

async function inWorker(
  request: RouteWorkerRequest,
): Promise<RouteWorkerResponse> {
  let response: RouteWorkerResponse | undefined;
  for (let attempt = 1; attempt <= WORKER_ATTEMPTS; attempt++) {
    response = await inWorkerOnce(request);
    if (response.ok || !response.error.startsWith(NO_ANSWER)) return response;
  }
  return {
    ok: false,
    error:
      `${NO_ANSWER} ${WORKER_DEADLINE_MS}ms in ${WORKER_ATTEMPTS} attempts`,
  };
}

const NO_ANSWER = "no answer within";

async function inWorkerOnce(
  request: RouteWorkerRequest,
): Promise<RouteWorkerResponse> {
  const started = Date.now();
  let answer: (response: RouteWorkerResponse) => void = () => {};
  const answered = new Promise<RouteWorkerResponse>((resolve) => {
    answer = resolve;
  });
  let worker: Worker;
  try {
    worker = await startLoadedWorker<RouteWorkerResponse>(
      new URL("./command_route_worker.ts", import.meta.url),
      {
        loadTimeoutMs: WORKER_DEADLINE_MS,
        attempts: 1,
        onMessage: answer,
        onError: (event) => {
          event.preventDefault();
          answer({ ok: false, error: event.message });
        },
      },
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      error: message.includes("did not load")
        ? `${NO_ANSWER} ${WORKER_DEADLINE_MS}ms`
        : message,
    };
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    worker.postMessage(request);
    return await Promise.race([
      answered,
      new Promise<RouteWorkerResponse>((resolve) => {
        timer = setTimeout(
          () =>
            resolve({
              ok: false,
              error: `${NO_ANSWER} ${WORKER_DEADLINE_MS}ms`,
            }),
          Math.max(0, WORKER_DEADLINE_MS - (Date.now() - started)),
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
    worker.terminate();
  }
}

async function inBatches<T, R>(
  items: readonly T[],
  size: number,
  run: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = [];
  for (let i = 0; i < items.length; i += size) {
    results.push(...await Promise.all(items.slice(i, i + size).map(run)));
  }
  return results;
}

Deno.test("command routes: each route loads alone in a fresh module graph with the full tree's schema and error handlers", async () => {
  await warmGatedModules();
  const full = await withMockedEnv(GATE_OFF_ENV, () => buildCommandTree());
  const requests: Array<RouteWorkerRequest & { expected: string }> = [
    ...ROOT_ROUTES.map((route) => ({
      args: [route.name],
      path: [route.name],
      expected: schemaOf(resolvePath(full, [route.name])!, [route.name]),
    })),
    ...GROUP_TABLES.flatMap(({ path: group, routes }) =>
      routes.map((route) => {
        const path = [...group, route.name];
        return {
          args: path,
          path,
          expected: schemaOf(resolvePath(full, path)!, path),
        };
      })
    ),
    { args: undefined, path: [], expected: schemaOf(full, []) },
  ];

  const results = await inBatches(requests, 4, async (request) => ({
    label: request.args?.join(" ") ?? "the full tree",
    expected: request.expected,
    response: await inWorker({
      args: request.args,
      path: request.path,
      env: GATE_OFF_ENV,
    }),
  }));

  for (const { label, expected, response } of results) {
    assert(response.ok, `${label}: ${response.ok ? "" : response.error}`);
    assertEquals(response.schema, expected, label);
  }

  // in a fresh graph, as in the binary: a command shared between two parents
  // keeps the parent its own module gave it unless the full tree re-parents it
  const fullTree = results[results.length - 1].response;
  assert(fullTree.ok);
  for (const { label, response } of results.slice(0, -1)) {
    assert(response.ok);
    for (const [path, handler] of Object.entries(response.errorHandlers)) {
      assertEquals(
        handler,
        fullTree.errorHandlers[path],
        `swamp ${path} (loading ${label}) reports refused input through a ` +
          "different error handler than with the full tree",
      );
    }
  }
});

Deno.test("command routes: a completion callback's routes in a fresh module graph resolve each completion from the same command, to the same values, as the full tree", async () => {
  const requests: RouteWorkerRequest[] = [
    ...ROOT_ROUTES.filter((route) => !route.hidden).map((route) => ({
      args: ["completions", "complete", "action", route.name],
      path: [route.name],
    })),
    { args: ["completions", "complete", "action"], path: [] },
  ];
  const [fullTree, ...results] = await inBatches(
    [{ args: undefined, path: [] }, ...requests],
    4,
    async (request) => ({
      label: request.args?.join(" ") ?? "the full tree",
      response: await inWorker(request),
    }),
  );
  assert(
    fullTree.response.ok,
    fullTree.response.ok ? "" : fullTree.response.error,
  );

  for (const { label, response } of results) {
    assert(response.ok, `${label}: ${response.ok ? "" : response.error}`);
    assert(
      Object.keys(response.completionOwners).length > 0,
      `${label}: nothing walked`,
    );
    for (const [path, owners] of Object.entries(response.completionOwners)) {
      assertEquals(
        owners,
        fullTree.response.completionOwners[path],
        `swamp ${path} (loading ${label}) resolves its completions from ` +
          "different commands than with the full tree",
      );
    }
    for (const [path, values] of Object.entries(response.completionValues)) {
      assertEquals(
        values,
        fullTree.response.completionValues[path],
        `swamp ${path} (loading ${label}) completes to different values ` +
          "than with the full tree",
      );
    }
  }
});

Deno.test("command routes: a root row names exactly its group's hidden subcommands", () => {
  const mismatched: string[] = [];
  for (
    const { path, routes } of GROUP_TABLES.filter((t) => t.path.length === 1)
  ) {
    const row = ROOT_ROUTES.find((r) => r.name === path[0]);
    const hidden = routes.filter((r) => r.hidden).map((r) => r.name);
    const listed = [...(row?.hiddenSubcommands ?? [])];
    if (JSON.stringify(hidden) !== JSON.stringify(listed)) {
      mismatched.push(
        `${path[0]}: the group hides [${hidden.join(", ")}], the row lists [${
          listed.join(", ")
        }]`,
      );
    }
  }
  // a missing entry sends a completion callback to the group alone, whose
  // refusal of the hidden subcommand lists none of its siblings
  assertEquals(
    mismatched,
    [],
    "set hiddenSubcommands on the group's row in src/cli/root_routes.ts:\n  " +
      mismatched.join("\n  "),
  );
});
