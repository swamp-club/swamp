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

async function makeTempDir(): Promise<AsyncDisposable & { path: string }> {
  const path = await Deno.realPath(
    await Deno.makeTempDir({ prefix: "swamp-workflow-search-" }),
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

async function registerRepo(
  home: string,
  name: string,
  workflowName: string,
): Promise<string> {
  const repo = join(home, "repos", name);
  const file = join(repo, "workflows", `workflow-${workflowName}.yaml`);
  await Deno.mkdir(dirname(file), { recursive: true });
  await Deno.writeTextFile(join(repo, ".swamp.yaml"), "swampVersion: '1'\n");
  await Deno.writeTextFile(
    file,
    `id: ${crypto.randomUUID()}
name: ${workflowName}
version: 1
jobs:
  - name: main
    steps:
      - name: s
        task:
          type: model_method
          modelIdOrName: db
          methodName: get
`,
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

Deno.test("workflowSearchCommand: takes --all-workspaces and a repeatable --workspace", async () => {
  const { workflowSearchCommand } = await import("./workflow_search.ts");
  const names = workflowSearchCommand.getOptions().map((o) => o.name);
  assertEquals(names.includes("all-workspaces"), true);
  assertEquals(names.includes("workspace"), true);
  assertEquals(workflowSearchCommand.getOption("workspace")?.collect, true);
});

Deno.test("workflowSearchCommand: --all-workspaces conflicts with --workspace", async () => {
  const { workflowSearchCommand } = await import("./workflow_search.ts");
  assertEquals(
    workflowSearchCommand.getOption("all-workspaces")?.conflicts,
    ["workspace"],
  );
});

Deno.test("workflowSearchAction: --repo-dir is refused with --all-workspaces", async () => {
  const { workflowSearchAction } = await import("./workflow_search.ts");
  const error = await assertRejects(
    () => workflowSearchAction({ allWorkspaces: true, repoDir: "/tmp/x" }),
    UserError,
  );
  assertStringIncludes(error.message, "--repo-dir");
});

Deno.test("workflowSearchAction: --server is refused with --workspace", async () => {
  const { workflowSearchAction } = await import("./workflow_search.ts");
  const error = await assertRejects(
    () =>
      workflowSearchAction({
        workspace: ["infra"],
        server: "http://127.0.0.1:1",
      }),
    UserError,
  );
  assertStringIncludes(error.message, "--server");
});

Deno.test("workflowSearchAction: --all-workspaces finds workflows in every registered workspace, ignoring SWAMP_REPO_DIR", async () => {
  const { workflowSearchAction } = await import("./workflow_search.ts");
  await using home = await makeTempDir();
  await registerRepo(home.path, "infra", "deploy-web");
  await registerRepo(home.path, "apps", "deploy-api");
  const lines = await withHome(
    home.path,
    () =>
      captureLog(() =>
        workflowSearchAction(
          { allWorkspaces: true, json: true },
          "deploy",
          "uses:db",
        )
      ),
    { SWAMP_REPO_DIR: join(home.path, "not-a-repo") },
  );
  const parsed = JSON.parse(lines.join("\n"));
  assertEquals(
    parsed.results.map((r: { workspace: string; name: string }) =>
      `${r.workspace}/${r.name}`
    ),
    ["apps/deploy-api", "infra/deploy-web"],
  );
  assertEquals(parsed.query, "deploy uses:db");
});

Deno.test("workflowSearchAction: an unknown --workspace name is a UserError that names it", async () => {
  const { workflowSearchAction } = await import("./workflow_search.ts");
  await using home = await makeTempDir();
  await registerRepo(home.path, "infra", "deploy");
  const error = await withHome(
    home.path,
    () =>
      assertRejects(
        () => workflowSearchAction({ workspace: ["nope"], json: true }),
        UserError,
      ),
  );
  assertStringIncludes(error.message, "nope");
});
