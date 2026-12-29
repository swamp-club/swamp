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

import { Command } from "@cliffy/command";
import { assertEquals } from "@std/assert";
import { dirname, join } from "@std/path";
import "../src/domain/models/models.ts";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import { withMockedEnv } from "../src/infrastructure/persistence/path_test_helpers.ts";
import { WorkspaceRegistryFileRepository } from "../src/infrastructure/persistence/workspace_registry_file_repository.ts";
import {
  BEHAVIOR_SEARCH_SYNTAX,
  createModelSearchCommand,
  MODEL_SEARCH_SYNTAX,
  modelSearchAction,
} from "../src/cli/commands/model_search.ts";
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

async function searchCommand(
  home: string,
  args: string[],
  extraEnv: Record<string, string | undefined> = {},
  syntax = BEHAVIOR_SEARCH_SYNTAX,
): Promise<{ query: string; names: string[] }> {
  const root = new Command()
    .name("swamp")
    .noExit()
    .globalOption("--json", "JSON output")
    .command("search", createModelSearchCommand(syntax));
  const lines = await withMockedEnv(
    { ...env(home), ...extraEnv },
    () =>
      captureLog(async () => {
        await root.parse(["search", ...args, "--json"]);
      }),
  );
  const parsed = JSON.parse(lines.join("\n"));
  return {
    query: parsed.query,
    names: parsed.results.map((r: { name: string }) => r.name),
  };
}

async function makeTaggedRepo(home: string): Promise<string> {
  const repo = join(home, "repos", "infra");
  const definition = (name: string, tier: string) =>
    `id: ${crypto.randomUUID()}\nname: ${name}\nversion: 1\ntags:\n  tier: ${tier}\n`;
  await makeRepo(repo, {
    "command/shell/aws-web.yaml": definition("aws-web", "web tier"),
    "command/shell/aws-db.yaml": definition("aws-db", "db tier"),
    "command/shell/gcp-web.yaml": definition("gcp-web", "web tier"),
  });
  await new WorkspaceRegistryFileRepository(join(home, "config")).update(
    (r) => {
      r.register({
        name: "infra",
        path: repo,
        createdAt: "2026-10-14T10:00:00.000Z",
        origin: "imported",
      });
    },
  );
  return repo;
}

Deno.test("behavior search: a query of several arguments is one query in this repo and across workspaces", async () => {
  await withTempHome(async (home) => {
    const repo = await makeTaggedRepo(home);
    const expected = { query: 'aws tag:tier="web tier"', names: ["aws-web"] };
    for (
      const scope of [
        ["--repo-dir", repo],
        ["--all-workspaces"],
        ["--workspace", "infra"],
      ]
    ) {
      for (const syntax of [BEHAVIOR_SEARCH_SYNTAX, MODEL_SEARCH_SYNTAX]) {
        assertEquals(
          await searchCommand(
            home,
            ["aws", "tag:tier=web tier", ...scope],
            {},
            syntax,
          ),
          expected,
        );
      }
    }
  });
});

Deno.test("behavior search: one argument is still the whole query, and none lists everything", async () => {
  await withTempHome(async (home) => {
    const repo = await makeTaggedRepo(home);
    assertEquals(
      await searchCommand(home, ["web aws", "--repo-dir", repo]),
      { query: "web aws", names: ["aws-web"] },
    );
    const all = await searchCommand(home, ["--repo-dir", repo]);
    assertEquals(all.query, "");
    assertEquals(all.names.sort(), ["aws-db", "aws-web", "gcp-web"]);
  });
});

Deno.test("behavior search: serve gets several arguments as one query, and no query for a bare search", async () => {
  const payloads: Record<string, unknown>[] = [];
  const server = Deno.serve(
    { port: 0, hostname: "127.0.0.1", onListen: () => {} },
    (req) => {
      const { socket, response } = Deno.upgradeWebSocket(req);
      socket.onmessage = (event) => {
        const request = JSON.parse(event.data as string);
        if (request.type === "model.search") payloads.push(request.payload);
        socket.send(JSON.stringify({
          type: request.type,
          id: request.id,
          payload: { data: { query: "", results: [] } },
        }));
      };
      return response;
    },
  );
  try {
    await withTempHome(async (home) => {
      const serve = {
        SWAMP_SERVE_URL: `ws://127.0.0.1:${server.addr.port}`,
      };
      const token = ["--token", "test-token"];
      await searchCommand(home, ["aws", "tag:tier=web tier", ...token], serve);
      await searchCommand(home, token, serve);
    });
  } finally {
    await server.shutdown();
  }
  assertEquals(payloads.map((p) => p.query), [
    'aws tag:tier="web tier"',
    undefined,
  ]);
  assertEquals("query" in payloads[1], false);
});
