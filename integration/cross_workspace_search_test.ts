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

import { DatabaseSync } from "node:sqlite";
import { assert, assertEquals } from "@std/assert";
import { dirname, join } from "@std/path";
import { emptyBehaviorQuery } from "../src/domain/models/behavior_query.ts";
import {
  BehaviorIndex,
  behaviorIndexPath,
} from "../src/infrastructure/persistence/behavior_index.ts";
import {
  DEFAULT_DEFINITION_SCAN_LIMITS,
  DefinitionScanSource,
} from "../src/infrastructure/persistence/definition_scan_source.ts";
import { WorkspaceRegistryFileRepository } from "../src/infrastructure/persistence/workspace_registry_file_repository.ts";
import { createLibSwampContext } from "../src/libswamp/context.ts";
import {
  createCrossWorkspaceSearchDeps,
  crossWorkspaceBehaviorSearch,
  type CrossWorkspaceSearchData,
  type CrossWorkspaceSearchDeps,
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

const LIMITS = { ...DEFAULT_DEFINITION_SCAN_LIMITS, maxFiles: 3 };

// files a test writes are always within the racy window of a real clock
const settledClock = () => Date.now() + 60_000;

async function run(
  configDir: string,
  dataDir: string,
  options: { live?: boolean } = {},
): Promise<{
  events: CrossWorkspaceSearchEvent[];
  data: CrossWorkspaceSearchData;
}> {
  using indexed = createCrossWorkspaceSearchDeps({
    configDir,
    dataDir,
    limits: LIMITS,
    indexClock: settledClock,
  });
  const deps: CrossWorkspaceSearchDeps = options.live
    ? {
      registryAccess: indexed.registryAccess,
      concurrency: indexed.concurrency,
      scanTimeoutMs: indexed.scanTimeoutMs,
      source: new DefinitionScanSource(LIMITS),
    }
    : indexed;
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

function indexed(dataDir: string): BehaviorIndex {
  const opened = BehaviorIndex.open(behaviorIndexPath(dataDir));
  assert(opened.status === "open", JSON.stringify(opened));
  return opened.index;
}

function indexedFiles(dataDir: string, folder: string): string[] {
  using index = indexed(dataDir);
  return [...index.rowsFor({ name: "x", folder }).keys()].sort();
}

function indexedFolders(dataDir: string): string[] {
  using index = indexed(dataDir);
  return index.workspaceFolders();
}

// a distinct mtime per write, since a same-size rewrite in one millisecond is
// guarded only by the racy-stat window the settled clock turns off
let writes = 0;
async function edit(path: string, text: string): Promise<void> {
  await Deno.writeTextFile(path, text);
  const mtime = new Date(Date.now() - 1_000_000_000 + (writes++) * 1000);
  await Deno.utime(path, mtime, mtime);
}

async function register(
  configDir: string,
  repos: Record<string, string>,
): Promise<void> {
  await new WorkspaceRegistryFileRepository(configDir).update((r) => {
    for (const [name, path] of Object.entries(repos)) {
      r.register({
        name,
        path,
        createdAt: "2026-10-14T10:00:00.000Z",
        origin: "imported",
      });
    }
  });
}

function shellFile(file: string): string {
  return join("models", "command", "shell", file);
}

Deno.test("crossWorkspaceBehaviorSearch: through the index, every skip and count matches a live search, cold and warm", async () => {
  await withTempDir(async (dir) => {
    const configDir = join(dir, "config");
    const dataDir = join(dir, "data");
    const repos = join(dir, "repos");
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
    await register(configDir, {
      apps: join(repos, "apps"),
      managed: join(repos, "managed"),
      huge: join(repos, "huge"),
    });

    const live = await run(configDir, dataDir, { live: true });
    const cold = await run(configDir, dataDir);
    const warm = await run(configDir, dataDir);

    assertEquals(cold.data, live.data);
    assertEquals(warm.data, live.data);
    assertEquals(indexedFolders(dataDir), [join(repos, "apps")]);
    assertEquals(indexedFiles(dataDir, join(repos, "apps")), [
      shellFile("api.yaml"),
    ]);
  });
});

Deno.test("crossWorkspaceBehaviorSearch: the index heals an in-place edit, a deleted definition, a removed workspace and a missing folder", async () => {
  await withTempDir(async (dir) => {
    const configDir = join(dir, "config");
    const dataDir = join(dir, "data");
    const infra = join(dir, "repos", "infra");
    const apps = join(dir, "repos", "apps");
    await makeRepo(infra, {
      "web.yaml": definition("web"),
      "db.yaml": definition("db"),
    });
    await makeRepo(apps, { "api.yaml": definition("api") });
    await register(configDir, { infra, apps });
    await run(configDir, dataDir);
    assertEquals(indexedFolders(dataDir), [apps, infra].sort());

    await edit(
      join(infra, "models", "command", "shell", "web.yaml"),
      definition("web-renamed"),
    );
    let { data } = await run(configDir, dataDir);
    assertEquals(data.results.map((r) => r.name), ["api", "db", "web-renamed"]);
    assertEquals(data, (await run(configDir, dataDir, { live: true })).data);

    await Deno.remove(join(infra, "models", "command", "shell", "db.yaml"));
    ({ data } = await run(configDir, dataDir));
    assertEquals(data.results.map((r) => r.name), ["api", "web-renamed"]);
    assertEquals(indexedFiles(dataDir, infra), [
      shellFile("web.yaml"),
    ]);

    await new WorkspaceRegistryFileRepository(configDir).update((r) =>
      r.remove("apps")
    );
    ({ data } = await run(configDir, dataDir));
    assertEquals(data.results.map((r) => r.name), ["web-renamed"]);
    assertEquals(indexedFolders(dataDir), [infra]);

    await Deno.remove(infra, { recursive: true });
    ({ data } = await run(configDir, dataDir));
    assertEquals(data.skipped, [{ workspace: "infra", reason: "missing" }]);
    assertEquals(indexedFolders(dataDir), []);
  });
});

Deno.test("crossWorkspaceBehaviorSearch: a corrupt index searches live and is rebuilt", async () => {
  await withTempDir(async (dir) => {
    const configDir = join(dir, "config");
    const dataDir = join(dir, "data");
    const infra = join(dir, "repos", "infra");
    await makeRepo(infra, { "web.yaml": definition("web") });
    await register(configDir, { infra });
    await run(configDir, dataDir);

    await Deno.writeTextFile(
      behaviorIndexPath(dataDir),
      "not a database ".repeat(512),
    );
    const { data } = await run(configDir, dataDir);

    assertEquals(data, (await run(configDir, dataDir, { live: true })).data);
    assertEquals(indexedFiles(dataDir, infra), [shellFile("web.yaml")]);
  });
});

Deno.test({
  name:
    "crossWorkspaceBehaviorSearch: an index that cannot be written searches live",
  ignore: Deno.build.os === "windows",
  fn: async () => {
    await withTempDir(async (dir) => {
      const configDir = join(dir, "config");
      const dataDir = join(dir, "data");
      const infra = join(dir, "repos", "infra");
      await makeRepo(infra, { "web.yaml": definition("web") });
      await register(configDir, { infra });
      const indexDir = dirname(behaviorIndexPath(dataDir));
      await Deno.mkdir(indexDir, { recursive: true });
      await Deno.chmod(indexDir, 0o500);
      try {
        // root ignores the mode: only assert where the folder cannot be written
        const probe = join(indexDir, "probe");
        if (await Deno.writeTextFile(probe, "").then(() => true, () => false)) {
          return;
        }

        const { data } = await run(configDir, dataDir);

        assertEquals(data.results.map((r) => r.name), ["web"]);
        assertEquals(
          data,
          (await run(configDir, dataDir, { live: true })).data,
        );
        assertEquals([...Deno.readDirSync(indexDir)], []);
      } finally {
        await Deno.chmod(indexDir, 0o700).catch(() => {});
      }
    });
  },
});

Deno.test("createCrossWorkspaceSearchDeps: with indexBusyTimeoutMs 0, a search against a write-locked index still answers in full", async () => {
  await withTempDir(async (dir) => {
    const configDir = join(dir, "config");
    const dataDir = join(dir, "data");
    const repo = join(dir, "repos", "infra");
    await makeRepo(repo, {
      "web.yaml": definition("web"),
      "db.yaml": definition("db"),
    });
    await new WorkspaceRegistryFileRepository(configDir).update((r) =>
      r.register({
        name: "infra",
        path: repo,
        createdAt: "2026-12-07T10:00:00.000Z",
        origin: "imported",
      })
    );
    // builds the file, so the blocking connection below has a schema
    const built = BehaviorIndex.open(behaviorIndexPath(dataDir));
    assert(built.status === "open");
    built.index.close();
    const blocker = new DatabaseSync(
      await Deno.realPath(behaviorIndexPath(dataDir)),
    );
    try {
      blocker.exec("BEGIN IMMEDIATE");
      using deps = createCrossWorkspaceSearchDeps({
        configDir,
        dataDir,
        indexClock: settledClock,
        indexBusyTimeoutMs: 0,
      });
      let data: CrossWorkspaceSearchData | undefined;
      for await (
        const event of crossWorkspaceBehaviorSearch(ctx, deps, {
          query: emptyBehaviorQuery,
          workspaces: "all",
        })
      ) {
        if (event.kind === "completed") data = event.data;
      }
      assert(data);
      assertEquals(data.results.map((r) => r.name), ["db", "web"]);
      assertEquals(data.skipped, []);
      blocker.exec("ROLLBACK");
    } finally {
      blocker.close();
    }
  });
});
