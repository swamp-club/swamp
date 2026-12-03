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
import { join } from "@std/path";
import { WorkspaceRegistryFileRepository } from "../../infrastructure/persistence/workspace_registry_file_repository.ts";
import { assertPathEquals } from "../../infrastructure/persistence/path_test_helpers.ts";
import { findCurrentWorkspace } from "./current_workspace.ts";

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

Deno.test("findCurrentWorkspace: a registry that cannot be read rejects, for the caller to handle", async () => {
  const registry = { load: () => Promise.reject(new Error("unreadable")) };
  await assertRejects(() => findCurrentWorkspace(registry, "/repo"), Error);
});
