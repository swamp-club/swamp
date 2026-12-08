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
import { dirname, join } from "@std/path";
import "../src/domain/models/models.ts";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import { withMockedEnv } from "../src/infrastructure/persistence/path_test_helpers.ts";
import { WorkspaceRegistryFileRepository } from "../src/infrastructure/persistence/workspace_registry_file_repository.ts";
import { modelSearchAction } from "../src/cli/commands/model_search.ts";
import { captureLog } from "../src/presentation/renderers/search_list_test_helpers.ts";

await initializeLogging({});

async function withTempHome(
  fn: (home: string) => Promise<void>,
): Promise<void> {
  const home = await Deno.realPath(
    await Deno.makeTempDir({ prefix: "swamp-search-cli-" }),
  );
  try {
    await fn(home);
  } finally {
    if (Deno.build.os === "windows") {
      await Deno.remove(home, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(home, { recursive: true });
    }
  }
}

async function write(path: string, text: string): Promise<void> {
  await Deno.mkdir(dirname(path), { recursive: true });
  await Deno.writeTextFile(path, text);
}

async function makeRepo(
  repo: string,
  definitions: Record<string, string>,
): Promise<void> {
  await write(join(repo, ".swamp.yaml"), "swampVersion: '1'\n");
  for (const [file, text] of Object.entries(definitions)) {
    await write(join(repo, "models", file), text);
  }
}

function env(home: string): Record<string, string | undefined> {
  return {
    SWAMP_HOME: home,
    SWAMP_CONFIG_DIR: join(home, "config"),
    SWAMP_REPO_DIR: undefined,
    SWAMP_SERVE_URL: undefined,
    SWAMP_SERVER_URL: undefined,
  };
}

async function searchJson(
  home: string,
  options: Record<string, unknown>,
  query?: string,
): Promise<Record<string, unknown>> {
  const lines = await withMockedEnv(
    env(home),
    () =>
      captureLog(() => modelSearchAction({ ...options, json: true }, query)),
  );
  return JSON.parse(lines.join("\n"));
}

Deno.test("behavior search --all-workspaces: JSON lists matches from every registered repo with trust, and skips a missing one", async () => {
  await withTempHome(async (home) => {
    const repos = join(home, "repos");
    await makeRepo(join(repos, "infra"), {
      "command/shell/web.yaml":
        "id: 11111111-1111-4111-8111-111111111111\nname: prod-web\nversion: 1\ndescription: serves the site\ntags:\n  env: prod\n",
    });
    await makeRepo(join(repos, "apps"), {
      "@someone/ext/web.yaml":
        'id: 22222222-2222-4222-8222-222222222222\nname: web-ext\nversion: 1\ntype: "@someone/ext"\nmethods:\n  create:\n    arguments: {}\n',
      "command/shell/db.yaml":
        "id: 33333333-3333-4333-8333-333333333333\nname: db\nversion: 1\n",
    });
    await new WorkspaceRegistryFileRepository(join(home, "config")).update(
      (r) => {
        for (const name of ["infra", "apps", "gone"]) {
          r.register({
            name,
            path: join(repos, name),
            createdAt: "2026-10-14T10:00:00.000Z",
            origin: "imported",
          });
        }
        r.markTrusted(join(repos, "infra"), "2026-10-14T11:00:00.000Z");
      },
    );

    const all = await searchJson(home, { allWorkspaces: true }, "web");
    const results = all.results as Record<string, unknown>[];
    assertEquals(
      results.map((r) => [r.workspace, r.name, r.trusted]),
      [["apps", "web-ext", false], ["infra", "prod-web", true]],
    );
    assertEquals(results[0].folder, join(repos, "apps"));
    assertEquals(results[0].methodOverrides, ["create"]);
    assertEquals("methods" in results[0], false);
    assertEquals(results[1].description, "serves the site");
    assertEquals(results[1].tags, { env: "prod" });
    assertEquals(Array.isArray(results[1].methods), true);
    assertEquals(all.skipped, [{ workspace: "gone", reason: "missing" }]);

    const named = await searchJson(home, { workspace: ["infra"] });
    assertEquals(
      (named.results as Record<string, unknown>[]).map((r) => r.name),
      ["prod-web"],
    );
    assertEquals(named.skipped, []);
  });
});

Deno.test("behavior search --all-workspaces: with no registry, JSON is an empty search", async () => {
  await withTempHome(async (home) => {
    assertEquals(await searchJson(home, { allWorkspaces: true }), {
      query: "",
      results: [],
      scanned: [],
      skipped: [],
      warnings: [],
    });
  });
});
