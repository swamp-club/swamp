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
import { ensureDir } from "@std/fs";
import { join } from "@std/path";
import { hasOwnCopies, sharedLockfileInstallDirs } from "./own_copies.ts";
import { assertPathEquals } from "./path_test_helpers.ts";

const own = (...skillsDirs: string[]) => ({
  skillsDirs,
  pulledRoot: ".swamp/pulled-extensions",
});

async function withRepo(fn: (repo: string) => Promise<void>): Promise<void> {
  const repo = await Deno.makeTempDir({ prefix: "swamp_test_" });
  try {
    await fn(repo);
  } finally {
    await Deno.remove(repo, { recursive: true });
  }
}

Deno.test("hasOwnCopies: every one of the checkout's skill dirs must hold the skill", async () => {
  await withRepo(async (repo) => {
    const dirs = [".kiro/skills", ".agents/skills"];
    const recorded = ".claude/skills/foo";
    await ensureDir(join(repo, ".kiro", "skills", "foo"));
    assertEquals(await hasOwnCopies(repo, recorded, own(...dirs)), false);
    await ensureDir(join(repo, ".agents", "skills", "foo"));
    assertEquals(await hasOwnCopies(repo, recorded, own(...dirs)), true);
  });
});

Deno.test("hasOwnCopies: a source file or a path that would leave the repo has no copies", async () => {
  await withRepo(async (repo) => {
    for (
      const file of [
        ".swamp/pulled-extensions/@x/y/models/a.ts",
        ".swamp/pulled-extensions/skills/../../../a",
        ".swamp/pulled-extensions/skills/../../../../a",
      ]
    ) {
      assertEquals(
        await hasOwnCopies(repo, file, own(".kiro/skills")),
        false,
      );
    }
  });
});

Deno.test("sharedLockfileInstallDirs: is undefined unless the lockfile is shared through managedConfig", async () => {
  await withRepo(async (repo) => {
    const write = (datastore: string) =>
      Deno.writeTextFile(
        join(repo, ".swamp.yaml"),
        `swampVersion: "1"\ninitializedAt: "2026-01-01T00:00:00.000Z"\n` +
          `tools:\n  - kiro\n${datastore}`,
      );
    assertEquals(await sharedLockfileInstallDirs(repo), undefined);
    await write("");
    assertEquals(await sharedLockfileInstallDirs(repo), undefined);
    await write(
      "datastore:\n  type: filesystem\n  path: store\n  managedConfig: true\n",
    );
    const dirs = await sharedLockfileInstallDirs(repo);
    assertEquals(dirs?.skillsDirs.length, 1);
    assertPathEquals(dirs!.skillsDirs[0], ".kiro/skills");
  });
});

Deno.test("hasOwnCopies: a skill dir that is a file holds no copies", async () => {
  await withRepo(async (repo) => {
    await ensureDir(join(repo, ".kiro"));
    await Deno.writeTextFile(join(repo, ".kiro", "skills"), "not a directory");
    assertEquals(
      await hasOwnCopies(repo, ".claude/skills/foo", own(".kiro/skills")),
      false,
    );
  });
});

Deno.test("sharedLockfileInstallDirs: is undefined when the repository marker cannot be parsed", async () => {
  await withRepo(async (repo) => {
    await Deno.writeTextFile(join(repo, ".swamp.yaml"), "tools: [unclosed");
    assertEquals(await sharedLockfileInstallDirs(repo), undefined);
  });
});
