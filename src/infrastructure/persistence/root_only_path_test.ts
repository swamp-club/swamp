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
import { type Lstat, type PathStat, RootOnlyPaths } from "./root_only_path.ts";

function rootsOwn(except: Record<string, Partial<PathStat>> = {}): Lstat {
  return async (path) => {
    const { isDirectory, isSymlink } = await Deno.lstat(path);
    return {
      isDirectory,
      isSymlink,
      uid: 0,
      gid: 0,
      mode: isSymlink ? 0o777 : isDirectory ? 0o755 : 0o644,
      ...except[path],
    };
  };
}

async function withTree(
  fn: (dir: string, repo: string) => Promise<void>,
): Promise<void> {
  const dir = await Deno.realPath(await Deno.makeTempDir());
  try {
    const repo = join(dir, "home", "repo");
    await Deno.mkdir(join(repo, "extensions", "models"), { recursive: true });
    await Deno.writeTextFile(join(repo, "extensions", "models", "a.ts"), "");
    await fn(dir, repo);
  } finally {
    if (Deno.build.os === "windows") {
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(dir, { recursive: true });
    }
  }
}

const inside = (path: string, except: Record<string, Partial<PathStat>>) =>
  new RootOnlyPaths(rootsOwn(except)).findSharedInside(path);
const along = (path: string, except: Record<string, Partial<PathStat>>) =>
  new RootOnlyPaths(rootsOwn(except)).findShared(path);

Deno.test("RootOnlyPaths: a tree only root can change holds nothing shared", async () => {
  await withTree(async (_dir, repo) => {
    assertEquals(await inside(repo, {}), null);
    assertEquals(await along(join(repo, "not", "there"), {}), null);
  });
});

Deno.test("RootOnlyPaths: finds what another user owns above, at and inside the path", async () => {
  await withTree(async (_dir, repo) => {
    const file = join(repo, "extensions", "models", "a.ts");
    for (const path of [dirname(repo), repo, file]) {
      assertEquals(await inside(repo, { [path]: { uid: 1000 } }), {
        path,
        reason: "belongs to uid 1000",
      });
    }
    assertEquals(await along(repo, { [file]: { uid: 1000 } }), null);
  });
});

Deno.test("RootOnlyPaths: finds what another user can write, by the group only when it is not root's", async () => {
  await withTree(async (_dir, repo) => {
    assertEquals(
      (await inside(repo, { [repo]: { mode: 0o757 } }))?.reason,
      "is writable by every user",
    );
    assertEquals(
      (await inside(repo, { [repo]: { mode: 0o775, gid: 50 } }))?.reason,
      "is writable by group 50",
    );
    assertEquals(await inside(repo, { [repo]: { mode: 0o775 } }), null);
  });
});

Deno.test("RootOnlyPaths: a sticky folder may hold root's path, but not be it", async () => {
  await withTree(async (_dir, repo) => {
    const sticky = { [dirname(repo)]: { mode: 0o1777 } };
    assertEquals(await along(repo, sticky), null);
    assertEquals((await along(dirname(repo), sticky))?.path, dirname(repo));
    const missing = join(dirname(repo), "missing", "repo");
    assertEquals((await along(missing, sticky))?.path, dirname(repo));
  });
});

Deno.test("RootOnlyPaths: follows a link to what its target allows, and a loop of links ends", async () => {
  await withTree(async (dir, repo) => {
    const link = join(dir, "link");
    await Deno.symlink(repo, link, { type: "dir" });
    assertEquals(
      (await inside(link, { [repo]: { uid: 1000 } }))?.path,
      repo,
    );
    assertEquals(
      (await inside(link, { [link]: { uid: 1000 } }))?.path,
      link,
    );
    assertEquals(await inside(link, {}), null);

    const theirs = join(dir, "theirs.ts");
    await Deno.writeTextFile(theirs, "");
    await Deno.symlink(theirs, join(repo, "linked.ts"), { type: "file" });
    assertEquals(
      (await inside(repo, { [theirs]: { uid: 1000 } }))?.path,
      theirs,
    );

    await Deno.symlink(join(repo, "b"), join(repo, "a"), { type: "file" });
    await Deno.symlink(join(repo, "a"), join(repo, "b"), { type: "file" });
    assertEquals(await inside(repo, {}), null);
  });
});
