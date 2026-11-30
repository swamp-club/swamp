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

function linkTest(
  name: string,
  fn: (dir: string, repo: string) => Promise<void>,
): void {
  Deno.test({
    name: `RootOnlyPaths: ${name}`,
    ignore: Deno.build.os === "windows",
    fn: () => withTree(fn),
  });
}

linkTest("follows a link to what its target allows", async (dir, repo) => {
  const link = join(dir, "link");
  await Deno.symlink(repo, link, { type: "dir" });
  assertEquals((await inside(link, { [repo]: { uid: 1000 } }))?.path, repo);
  assertEquals((await inside(link, { [link]: { uid: 1000 } }))?.path, link);
  assertEquals(await inside(link, {}), null);

  const theirs = join(dir, "theirs.ts");
  await Deno.writeTextFile(theirs, "");
  await Deno.symlink(theirs, join(repo, "linked.ts"), { type: "file" });
  assertEquals((await inside(repo, { [theirs]: { uid: 1000 } }))?.path, theirs);
});

linkTest(
  "a relative link inside a linked folder is followed from the real folder",
  async (dir, repo) => {
    const shared = join(dir, "home", "shared");
    const elsewhere = join(dir, "shared");
    for (const folder of [shared, elsewhere]) await Deno.mkdir(folder);
    const moved = join(dir, "moved");
    await Deno.symlink(repo, moved, { type: "dir" });
    await Deno.symlink("../shared", join(repo, "ext"), { type: "dir" });
    assertEquals(
      (await inside(moved, { [shared]: { uid: 1000 } }))?.path,
      shared,
    );
    assertEquals(await inside(moved, { [elsewhere]: { uid: 1000 } }), null);
  },
);

linkTest("a target's .. climbs from the real folder", async (dir, repo) => {
  const shared = join(dir, "home", "shared");
  await Deno.mkdir(shared);
  await Deno.symlink(repo, join(dir, "hop"), { type: "dir" });
  await Deno.symlink("hop/../shared", join(dir, "link"), { type: "dir" });
  assertEquals(
    (await along(join(dir, "link"), { [shared]: { uid: 1000 } }))?.path,
    shared,
  );
});

linkTest(
  "a path missing under a linked sticky folder is refused, as under the folder",
  async (dir, repo) => {
    const tmp = join(dir, "tmp");
    await Deno.symlink(repo, tmp, { type: "dir" });
    const sticky = { [repo]: { mode: 0o1777 } };
    assertEquals((await along(join(tmp, "missing"), sticky))?.path, repo);
    assertEquals(await along(join(tmp, "extensions"), sticky), null);
  },
);

linkTest("a loop of links is refused", async (_dir, repo) => {
  await Deno.symlink(join(repo, "b"), join(repo, "a"), { type: "file" });
  await Deno.symlink(join(repo, "a"), join(repo, "b"), { type: "file" });
  assertEquals((await inside(repo, {}))?.reason, "is in a loop of links");
});

Deno.test("RootOnlyPaths: a path below a file is judged by what is there", async () => {
  await withTree(async (_dir, repo) => {
    const file = join(repo, "extensions", "models", "a.ts");
    assertEquals(await along(join(file, "x", "y"), {}), null);
    assertEquals(
      (await along(join(file, "x"), { [file]: { uid: 1000 } }))?.path,
      file,
    );
  });
});

linkTest("a link to a standard device is not shared", async (_dir, repo) => {
  for (const device of ["null", "stdout"]) {
    await Deno.symlink(`/dev/${device}`, join(repo, device), { type: "file" });
  }
  const up = repo.split("/").map(() => "..").join("/");
  await Deno.symlink(`${up}/dev/null`, join(repo, "relative"), {
    type: "file",
  });
  assertEquals(await inside(repo, {}), null);
});

linkTest(
  "a link to a place that cannot be checked is refused by its own name",
  async (_dir, repo) => {
    const errors = [
      new Deno.errors.NotCapable('Requires all access to "/dev"'),
      new Deno.errors.PermissionDenied("Permission denied"),
    ];
    const link = join(repo, "link");
    for (
      const [target, refused] of [
        ["/dev/shm/theirs", "/dev"],
        ["/dev/null/../shm", "/dev"],
        ["/proc/1/cwd", "/proc"],
        ["/sys/kernel", "/sys"],
      ]
    ) {
      await Deno.symlink(target, link, { type: "file" });
      for (const error of errors) {
        const lstat: Lstat = (path) =>
          path === refused || path.startsWith(`${refused}/`)
            ? Promise.reject(error)
            : rootsOwn()(path);
        assertEquals(await new RootOnlyPaths(lstat).findSharedInside(repo), {
          path: link,
          reason: `leads to ${refused}, which swamp cannot check`,
        });
      }
      await Deno.remove(link);
    }
  },
);

Deno.test("RootOnlyPaths: a folder that cannot be checked is refused, and any other error is not hidden", async () => {
  await withTree(async (_dir, repo) => {
    const failing = (error: Error) =>
      new RootOnlyPaths((path) =>
        path === repo ? Promise.reject(error) : rootsOwn()(path)
      );
    assertEquals(
      await failing(new Deno.errors.NotCapable("no")).findSharedInside(repo),
      { path: repo, reason: "cannot be checked by swamp" },
    );
    await assertRejects(
      () => failing(new Error("disk")).findShared(repo),
      Error,
      "disk",
    );
  });
});
