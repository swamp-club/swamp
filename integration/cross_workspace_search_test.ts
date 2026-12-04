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
import { emptyBehaviorQuery } from "../src/domain/models/behavior_query.ts";
import { DEFAULT_DEFINITION_SCAN_LIMITS } from "../src/infrastructure/persistence/definition_scan_source.ts";
import { WorkspaceRegistryFileRepository } from "../src/infrastructure/persistence/workspace_registry_file_repository.ts";
import { createLibSwampContext } from "../src/libswamp/context.ts";
import {
  createCrossWorkspaceSearchDeps,
  crossWorkspaceBehaviorSearch,
  type CrossWorkspaceSearchData,
  type CrossWorkspaceSearchEvent,
} from "../src/libswamp/workspace/cross_workspace_search.ts";

const ctx = createLibSwampContext();

async function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await Deno.realPath(
    await Deno.makeTempDir({ prefix: "swamp-cross-search-" }),
  );
  try {
    await fn(dir);
  } finally {
    if (Deno.build.os === "windows") {
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(dir, { recursive: true });
    }
  }
}

async function write(path: string, text: string): Promise<void> {
  await Deno.mkdir(dirname(path), { recursive: true });
  await Deno.writeTextFile(path, text);
}

async function makeRepo(
  dir: string,
  definitions: Record<string, string>,
  marker = "swampVersion: '1'\n",
): Promise<void> {
  await write(join(dir, ".swamp.yaml"), marker);
  for (const [file, text] of Object.entries(definitions)) {
    await write(join(dir, "models", "command", "shell", file), text);
  }
}

function definition(name: string): string {
  return `id: ${crypto.randomUUID()}\nname: ${name}\nversion: 1\n`;
}

async function snapshot(dir: string): Promise<Record<string, string>> {
  const files: Record<string, string> = {};
  try {
    for await (const entry of Deno.readDir(dir)) {
      if (entry.isFile) {
        files[entry.name] = await Deno.readTextFile(join(dir, entry.name));
      }
    }
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) throw error;
  }
  return files;
}

async function run(
  configDir: string,
  dataDir: string,
): Promise<{
  events: CrossWorkspaceSearchEvent[];
  data: CrossWorkspaceSearchData;
}> {
  const deps = createCrossWorkspaceSearchDeps({
    configDir,
    dataDir,
    limits: { ...DEFAULT_DEFINITION_SCAN_LIMITS, maxFiles: 3 },
  });
  const events: CrossWorkspaceSearchEvent[] = [];
  for await (
    const event of crossWorkspaceBehaviorSearch(ctx, deps, {
      query: emptyBehaviorQuery,
      workspaces: "all",
    })
  ) {
    events.push(event);
  }
  const last = events.at(-1);
  if (last?.kind !== "completed") throw new Error(JSON.stringify(events));
  return { events, data: last.data };
}

Deno.test("crossWorkspaceBehaviorSearch: searches registered repos through the real scan and leaves the registry as it was", async () => {
  await withTempDir(async (dir) => {
    const configDir = join(dir, "config");
    const dataDir = join(dir, "data");
    const repos = join(dir, "repos");
    await makeRepo(join(repos, "infra"), {
      "web.yaml": definition("web"),
      "db.yaml": definition("db"),
    });
    await makeRepo(join(repos, "apps"), {
      "api.yaml": definition("api"),
      "broken.yaml": "name: [unclosed\n",
    });
    await makeRepo(
      join(repos, "managed"),
      { "hidden.yaml": definition("hidden") },
      "swampVersion: '1'\ndatastore:\n  type: filesystem\n  managedConfig: true\n",
    );
    await makeRepo(join(repos, "huge"), {
      "a.yaml": definition("a"),
      "b.yaml": definition("b"),
      "c.yaml": definition("c"),
      "d.yaml": definition("d"),
    });

    const registry = new WorkspaceRegistryFileRepository(configDir);
    await registry.update((r) => {
      for (const name of ["infra", "apps", "managed", "huge", "gone"]) {
        r.register({
          name,
          path: join(repos, name),
          createdAt: "2026-10-14T10:00:00.000Z",
          origin: "imported",
        });
      }
      r.markTrusted(join(repos, "infra"), "2026-10-14T11:00:00.000Z");
    });
    const before = await snapshot(configDir);

    const { events, data } = await run(configDir, dataDir);

    assertEquals(
      data.results.map((r) => [r.workspace.name, r.name, r.trusted]),
      [
        ["apps", "api", false],
        ["infra", "db", true],
        ["infra", "web", true],
      ],
    );
    assertEquals(data.results[0].workspace.folder, join(repos, "apps"));
    assertEquals(data.scanned, [
      { workspace: "apps", brokenFiles: 1, matched: 1 },
      { workspace: "infra", brokenFiles: 0, matched: 2 },
    ]);
    assertEquals(data.skipped, [
      { workspace: "gone", reason: "missing" },
      {
        workspace: "huge",
        reason: "too_large",
        limit: { name: "files", value: 3 },
      },
      { workspace: "managed", reason: "managed_config" },
    ]);
    assertEquals(
      events.filter((e) => e.kind !== "completed").length,
      5,
    );
    assertEquals(await snapshot(configDir), before);
  });
});

Deno.test("crossWorkspaceBehaviorSearch: before any registry exists, searches the data dir's workspaces and writes nothing", async () => {
  await withTempDir(async (dir) => {
    const configDir = join(dir, "config");
    const dataDir = join(dir, "data");
    await makeRepo(join(dataDir, "workspaces", "first"), {
      "web.yaml": definition("web"),
    });

    const { data } = await run(configDir, dataDir);

    assertEquals(
      data.results.map((r) => [r.workspace.name, r.name]),
      [["first", "web"]],
    );
    assertEquals(await snapshot(configDir), {});
  });
});

Deno.test({
  name:
    "crossWorkspaceBehaviorSearch: a definition file that cannot be read is counted broken, and the workspace's other definitions are found",
  ignore: Deno.build.os === "windows",
  fn: async () => {
    await withTempDir(async (dir) => {
      const configDir = join(dir, "config");
      const dataDir = join(dir, "data");
      const repo = join(dir, "repos", "infra");
      await makeRepo(repo, {
        "api.yaml": definition("api"),
        "db.yaml": definition("db"),
        "web.yaml": definition("web"),
      });
      const registry = new WorkspaceRegistryFileRepository(configDir);
      await registry.update((r) => {
        r.register({
          name: "infra",
          path: repo,
          createdAt: "2026-10-14T10:00:00.000Z",
          origin: "imported",
        });
      });
      const locked = join(repo, "models", "command", "shell", "api.yaml");
      await Deno.chmod(locked, 0o000);
      try {
        // root ignores the mode: only assert where the file cannot be read
        if (await Deno.readFile(locked).then(() => true, () => false)) return;

        const { data } = await run(configDir, dataDir);

        assertEquals(data.results.map((r) => r.name), ["db", "web"]);
        assertEquals(data.scanned, [
          { workspace: "infra", brokenFiles: 1, matched: 2 },
        ]);
        assertEquals(data.skipped, []);
      } finally {
        await Deno.chmod(locked, 0o644).catch(() => {});
      }
    });
  },
});
