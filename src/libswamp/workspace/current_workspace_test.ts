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

import { assertEquals, assertRejects } from "@std/assert";
import { join, resolve } from "@std/path";
import { WorkspaceRegistry } from "../../domain/workspace/workspace_registry.ts";
import { WorkspaceRegistryFileRepository } from "../../infrastructure/persistence/workspace_registry_file_repository.ts";
import {
  assertPathEquals,
  withMockedEnv,
} from "../../infrastructure/persistence/path_test_helpers.ts";
import { createLibSwampContext } from "../context.ts";
import {
  createRegisteredWorkspaceNamesLookup,
  findCurrentWorkspace,
  lookUpRegisteredWorkspaceNames,
} from "./current_workspace.ts";

async function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
  // The real path, as imports register folders by it (/var vs /private/var).
  const dir = await Deno.realPath(
    await Deno.makeTempDir({ prefix: "swamp-current-workspace-" }),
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

async function registered(dir: string, name: string, path: string) {
  const registry = new WorkspaceRegistryFileRepository(join(dir, "config"));
  await registry.update((r) =>
    r.register({ name, path, createdAt: "2026-12-01T00:00:00.000Z" })
  );
  return registry;
}

Deno.test("findCurrentWorkspace: names the registered workspace at the repo's folder", async () => {
  await withTempDir(async (dir) => {
    const repo = join(dir, "infra");
    await Deno.mkdir(repo);
    const registry = await registered(dir, "infra", repo);
    const found = await findCurrentWorkspace(registry, repo);
    assertEquals(found?.name, "infra");
    assertPathEquals(found!.folder, repo);
  });
});

Deno.test("findCurrentWorkspace: undefined for a repo that is not registered", async () => {
  await withTempDir(async (dir) => {
    const repo = join(dir, "infra");
    const other = join(dir, "other");
    await Deno.mkdir(repo);
    await Deno.mkdir(other);
    const registry = await registered(dir, "infra", repo);
    assertEquals(await findCurrentWorkspace(registry, other), undefined);
  });
});

Deno.test("findCurrentWorkspace: undefined when there is no registry", async () => {
  await withTempDir(async (dir) => {
    const registry = new WorkspaceRegistryFileRepository(join(dir, "config"));
    assertEquals(await findCurrentWorkspace(registry, dir), undefined);
  });
});

Deno.test({
  name:
    "findCurrentWorkspace: a repo reached through a link names its folder's workspace",
  ignore: Deno.build.os === "windows",
  fn: async () => {
    await withTempDir(async (dir) => {
      const repo = join(dir, "infra");
      const link = join(dir, "infra-link");
      await Deno.mkdir(repo);
      await Deno.symlink(repo, link, { type: "dir" });
      const registry = await registered(dir, "infra", repo);
      assertEquals((await findCurrentWorkspace(registry, link))?.name, "infra");
    });
  },
});

function listing(...entries: [name: string, path: string][]) {
  const registry = WorkspaceRegistry.fromEntries(
    entries.map(([name, path]) => ({
      name,
      path,
      createdAt: "2026-12-01T00:00:00.000Z",
    })),
  );
  return { load: () => Promise.resolve(registry) };
}

Deno.test("findCurrentWorkspace: a registered repo is found without looking up any other folder", async () => {
  const repo = resolve("/w/repo");
  const looked: string[] = [];
  const found = await findCurrentWorkspace(
    listing(["a", "/w/a"], ["b", "/w/b"], ["repo", repo]),
    repo,
    (path) => {
      looked.push(path);
      return Promise.resolve(path);
    },
  );
  assertEquals(found?.name, "repo");
  assertEquals(looked, [repo]);
});

Deno.test("findCurrentWorkspace: a folder listed by its path wins over an earlier link to it", async () => {
  const repo = resolve("/w/repo");
  const found = await findCurrentWorkspace(
    listing(["link", "/w/link"], ["repo", repo]),
    repo,
    (path) => Promise.resolve(path === "/w/link" ? repo : path),
  );
  assertEquals(found?.name, "repo");
});

Deno.test("findCurrentWorkspace: of several links to the repo the first listed wins, whichever answers first", async () => {
  const repo = resolve("/w/repo");
  const first = Promise.withResolvers<string>();
  const found = await findCurrentWorkspace(
    listing(["gone", "/w/gone"], ["one", "/w/one"], ["two", "/w/two"]),
    repo,
    (path) => {
      if (path === "/w/one") return first.promise;
      if (path === "/w/two") {
        // in a later task, so whatever takes the first answer has taken this one
        setTimeout(() => first.resolve(repo));
        return Promise.resolve(repo);
      }
      return Promise.resolve(path);
    },
  );
  assertEquals(found?.name, "one");
});

Deno.test("findCurrentWorkspace: a link far down a long list is found, with at most 32 lookups at once", async () => {
  const repo = resolve("/w/repo");
  let active = 0;
  let most = 0;
  const found = await findCurrentWorkspace(
    listing(
      ...Array.from(
        { length: 100 },
        (_, i): [string, string] => [`w${i}`, `/w/${i}`],
      ),
    ),
    repo,
    async (path) => {
      most = Math.max(most, ++active);
      await Promise.resolve();
      active--;
      return path === "/w/99" ? repo : path;
    },
  );
  assertEquals(found?.name, "w99");
  assertEquals(most, 32);
});

Deno.test({
  name:
    "findCurrentWorkspace: an entry stored as a link names its folder's workspace, past entries whose folder is gone",
  ignore: Deno.build.os === "windows",
  fn: async () => {
    await withTempDir(async (dir) => {
      const repo = join(dir, "infra");
      const link = join(dir, "infra-link");
      await Deno.mkdir(repo);
      await Deno.symlink(repo, link, { type: "dir" });
      const found = await findCurrentWorkspace(
        listing(["gone", join(dir, "gone")], ["infra", link]),
        repo,
      );
      assertEquals(found?.name, "infra");
    });
  },
});

Deno.test("findCurrentWorkspace: a registry that cannot be read rejects, for the caller to handle", async () => {
  const registry = { load: () => Promise.reject(new Error("unreadable")) };
  await assertRejects(() => findCurrentWorkspace(registry, "/repo"), Error);
});

Deno.test("createRegisteredWorkspaceNamesLookup: no registry file reads as no names", async () => {
  await withTempDir(async (dir) => {
    const names = await withMockedEnv(
      { SWAMP_CONFIG_DIR: join(dir, "config") },
      () => createRegisteredWorkspaceNamesLookup()(),
    );
    assertEquals(names, []);
  });
});

Deno.test("createRegisteredWorkspaceNamesLookup: lists every registered name", async () => {
  await withTempDir(async (dir) => {
    const configDir = join(dir, "config");
    await new WorkspaceRegistryFileRepository(configDir).update((r) => {
      r.register({
        name: "infra",
        path: join(dir, "a"),
        createdAt: "2026-12-01T00:00:00.000Z",
      });
      r.register({
        name: "apps",
        path: join(dir, "b"),
        createdAt: "2026-12-01T00:00:00.000Z",
      });
    });
    const names = await withMockedEnv(
      { SWAMP_CONFIG_DIR: configDir },
      () => createRegisteredWorkspaceNamesLookup()(),
    );
    assertEquals([...names].sort(), ["apps", "infra"]);
  });
});

Deno.test("lookUpRegisteredWorkspaceNames: a lookup that throws, or none, reads as unknown", async () => {
  const ctx = createLibSwampContext();
  assertEquals(
    await lookUpRegisteredWorkspaceNames(
      ctx,
      () => Promise.reject(new Error("broken")),
    ),
    undefined,
  );
  assertEquals(await lookUpRegisteredWorkspaceNames(ctx, undefined), undefined);
});
