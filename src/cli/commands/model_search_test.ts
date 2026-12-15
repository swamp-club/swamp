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

import { assertEquals, assertRejects, assertStringIncludes } from "@std/assert";
import { dirname, join } from "@std/path";
import { initializeLogging } from "../../infrastructure/logging/logger.ts";
import { UserError } from "../../domain/errors.ts";
import { withMockedEnv } from "../../infrastructure/persistence/path_test_helpers.ts";
import { WorkspaceRegistryFileRepository } from "../../infrastructure/persistence/workspace_registry_file_repository.ts";
import { captureLog } from "../../presentation/renderers/search_list_test_helpers.ts";

import "../../domain/models/models.ts";

await initializeLogging({});

Deno.test("modelSearchCommand module loads", async () => {
  const { modelSearchCommand } = await import("./model_search.ts");
  assertEquals(modelSearchCommand.getName(), "search");
});

Deno.test("modelSearchCommand has correct description", async () => {
  const { modelSearchCommand } = await import("./model_search.ts");
  assertEquals(
    modelSearchCommand.getShortDescription(),
    "Search for model definitions in this repo or in registered workspaces",
  );
  assertStringIncludes(
    modelSearchCommand.getDescription(),
    "Piped or redirected, it prints a plain list and exits",
  );
});

Deno.test("modelSearchCommand is registered as subcommand of the model group", async () => {
  const modelCommand = await (await import("./model.ts")).createModelCommand();
  const commands = modelCommand.getCommands();
  const searchCmd = commands.find((c) => c.getName() === "search");
  assertEquals(searchCmd !== undefined, true);
});

Deno.test("modelSearchCommand has --all option", async () => {
  const { modelSearchCommand } = await import("./model_search.ts");
  const options = modelSearchCommand.getOptions();
  const allOption = options.find((o) => o.name === "all");
  assertEquals(allOption !== undefined, true);
});

Deno.test("model list alias has --all option", async () => {
  const modelCommand = await (await import("./model.ts")).createModelCommand();
  const listCmd = modelCommand.getCommand("list", true);
  assertEquals(listCmd !== undefined, true);
  const options = listCmd!.getOptions();
  const allOption = options.find((o) => o.name === "all");
  assertEquals(allOption !== undefined, true);
});

async function makeTempDir(): Promise<AsyncDisposable & { path: string }> {
  const path = await Deno.realPath(
    await Deno.makeTempDir({ prefix: "swamp-model-search-" }),
  );
  return {
    path,
    [Symbol.asyncDispose]: async () => {
      if (Deno.build.os === "windows") {
        await Deno.remove(path, { recursive: true }).catch(() => {});
      } else {
        await Deno.remove(path, { recursive: true });
      }
    },
  };
}

async function registerRepo(home: string, name: string): Promise<string> {
  const repo = join(home, "repos", name);
  const file = join(repo, "models", "command", "shell", "web.yaml");
  await Deno.mkdir(dirname(file), { recursive: true });
  await Deno.writeTextFile(join(repo, ".swamp.yaml"), "swampVersion: '1'\n");
  await Deno.writeTextFile(
    file,
    `id: ${crypto.randomUUID()}\nname: web\nversion: 1\n`,
  );
  await new WorkspaceRegistryFileRepository(join(home, "config")).update(
    (r) => {
      r.register({
        name,
        path: repo,
        createdAt: "2026-10-14T10:00:00.000Z",
        origin: "imported",
      });
    },
  );
  return repo;
}

function withHome<T>(
  home: string,
  fn: () => Promise<T>,
  extra: Record<string, string | undefined> = {},
): Promise<T> {
  return withMockedEnv({
    SWAMP_HOME: home,
    SWAMP_CONFIG_DIR: join(home, "config"),
    SWAMP_REPO_DIR: undefined,
    SWAMP_SERVE_URL: undefined,
    SWAMP_SERVER_URL: undefined,
    ...extra,
  }, fn);
}

Deno.test("createModelSearchCommand: both surfaces and the list alias take --all-workspaces and a repeatable --workspace", async () => {
  const { modelSearchCommand } = await import("./model_search.ts");
  const behaviorCommand = await (await import("./behavior.ts"))
    .createBehaviorCommand();
  const modelCommand = await (await import("./model.ts")).createModelCommand();
  for (
    const command of [
      modelSearchCommand,
      behaviorCommand.getCommand("search", true)!,
      behaviorCommand.getCommand("list", true)!,
      modelCommand.getCommand("list", true)!,
    ]
  ) {
    const names = command.getOptions().map((o) => o.name);
    assertEquals(names.includes("all-workspaces"), true);
    assertEquals(names.includes("workspace"), true);
    assertEquals(command.getOption("workspace")?.collect, true);
  }
});

Deno.test("modelSearchAction: --repo-dir is refused with --all-workspaces", async () => {
  const { modelSearchAction } = await import("./model_search.ts");
  const error = await assertRejects(
    () => modelSearchAction({ allWorkspaces: true, repoDir: "/tmp/x" }),
    UserError,
  );
  assertStringIncludes(error.message, "--repo-dir");
});

Deno.test("modelSearchAction: --server is refused with --workspace", async () => {
  const { modelSearchAction } = await import("./model_search.ts");
  const error = await assertRejects(
    () =>
      modelSearchAction({
        workspace: ["infra"],
        server: "http://127.0.0.1:1",
      }),
    UserError,
  );
  assertStringIncludes(error.message, "--server");
});

Deno.test("modelSearchCommand: --all-workspaces and --workspace together are refused", async () => {
  const { createModelSearchCommand, BEHAVIOR_SEARCH_SYNTAX } = await import(
    "./model_search.ts"
  );
  const command = createModelSearchCommand(BEHAVIOR_SEARCH_SYNTAX)
    .noExit()
    .action(() => {});
  await assertRejects(
    () => command.parse(["--all-workspaces", "--workspace", "infra"]),
    Error,
    "conflicts",
  );
});

Deno.test("modelSearchAction: SWAMP_REPO_DIR is ignored with --all-workspaces", async () => {
  const { modelSearchAction } = await import("./model_search.ts");
  await using home = await makeTempDir();
  await registerRepo(home.path, "infra");
  const lines = await withHome(
    home.path,
    () =>
      captureLog(() =>
        modelSearchAction({ allWorkspaces: true, json: true }, "web")
      ),
    { SWAMP_REPO_DIR: join(home.path, "not-a-repo") },
  );
  const parsed = JSON.parse(lines.join("\n"));
  assertEquals(
    parsed.results.map((r: { workspace: string }) => r.workspace),
    ["infra"],
  );
});

Deno.test("modelSearchAction: an unknown --workspace name is a UserError that names it", async () => {
  const { modelSearchAction } = await import("./model_search.ts");
  await using home = await makeTempDir();
  await registerRepo(home.path, "infra");
  const error = await withHome(
    home.path,
    () =>
      assertRejects(
        () => modelSearchAction({ workspace: ["nope"], json: true }),
        UserError,
      ),
  );
  assertStringIncludes(error.message, "nope");
});

Deno.test("stateSearchInput: a search without --state or --adopt is not filtered, flag or not", async () => {
  const { stateSearchInput } = await import("./model_search.ts");
  assertEquals(stateSearchInput({}, () => undefined), undefined);
  assertEquals(
    stateSearchInput({ all: true }, () => "1"),
    undefined,
  );
});

Deno.test("stateSearchInput: --state and --adopt are refused naming the flag while it is off", async () => {
  const { stateSearchInput } = await import("./model_search.ts");
  for (const options of [{ state: "draft" }, { adopt: true }]) {
    const error = (() => {
      try {
        stateSearchInput(options, () => undefined);
      } catch (e) {
        return e as Error;
      }
    })();
    assertEquals(error instanceof UserError, true);
    assertStringIncludes(error!.message, "SWAMP_EXPERIMENTAL_STATE_SEARCH=1");
  }
});

Deno.test("stateSearchInput: with the flag, states are split and de-duplicated, and other searches are refused", async () => {
  const { stateSearchInput } = await import("./model_search.ts");
  const on = () => "1";
  assertEquals(
    stateSearchInput({ state: " draft, review,draft" }, on),
    {
      state: ["draft", "review"],
      adopt: false,
    },
  );
  assertEquals(
    stateSearchInput({ state: "draft", adopt: true }, on),
    { state: ["draft"], adopt: true },
  );
  for (
    const [options, text] of [
      [{ adopt: true }, "--adopt requires --state"],
      [{ state: " , " }, "at least one state"],
      [{ state: "draft", allWorkspaces: true }, "--all-workspaces"],
      [{ state: "draft", workspace: ["a"] }, "--workspace"],
    ] as const
  ) {
    const error = (() => {
      try {
        stateSearchInput(options, on);
      } catch (e) {
        return e as Error;
      }
    })();
    assertEquals(error instanceof UserError, true, text);
    assertStringIncludes(error!.message, text);
  }
});

Deno.test("modelSearchCommand: --state and --adopt are hidden options", async () => {
  const { modelSearchCommand } = await import("./model_search.ts");
  for (const name of ["state", "adopt"]) {
    const option = modelSearchCommand.getOption(name, true);
    assertEquals(option?.hidden, true, name);
  }
});

async function searchThroughServe(
  data: Record<string, unknown>,
): Promise<Array<{ type: string; payload?: Record<string, unknown> }>> {
  const { modelSearchAction } = await import("./model_search.ts");
  const requests: Array<{ type: string; payload?: Record<string, unknown> }> =
    [];
  const server = Deno.serve(
    { port: 0, hostname: "127.0.0.1", onListen: () => {} },
    (req) => {
      const { socket, response } = Deno.upgradeWebSocket(req);
      socket.onmessage = (event) => {
        const request = JSON.parse(event.data as string);
        requests.push(request);
        socket.send(JSON.stringify({
          type: request.type,
          id: request.id,
          payload: { data },
        }));
      };
      return response;
    },
  );
  try {
    await withMockedEnv({
      SWAMP_EXPERIMENTAL_STATE_SEARCH: "1",
      SWAMP_SERVE_URL: `ws://127.0.0.1:${server.addr.port}`,
      SWAMP_SERVER_URL: undefined,
    }, () =>
      modelSearchAction({
        state: "review",
        adopt: true,
        token: "test-token",
        json: true,
      }));
  } finally {
    await server.shutdown();
  }
  return requests;
}

Deno.test("modelSearchAction: --state and --adopt go to a serve connection, and a reply echoing the state with no matches is an empty result", async () => {
  const requests = await searchThroughServe({
    query: "",
    results: [],
    state: ["review"],
  });
  const search = requests.find((r) => r.type === "model.search");
  assertEquals(search?.payload?.state, ["review"]);
  assertEquals(search?.payload?.adopt, true);
});

Deno.test("modelSearchAction: --state through a serve whose reply carries no state is refused, not shown unfiltered", async () => {
  const error = await assertRejects(
    () =>
      searchThroughServe({
        query: "",
        results: [{ id: "id-1", name: "web", type: "command/shell" }],
      }),
    UserError,
  );
  assertStringIncludes(error.message, "does not support --state");
});
