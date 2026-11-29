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
import { join } from "@std/path";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import {
  readSwampSources,
  resolveMountedSourceDirs,
} from "../src/infrastructure/persistence/swamp_sources_repository.ts";
import { createLibSwampContext } from "../src/libswamp/context.ts";
import { createSourceAddDeps, sourceAdd } from "../src/libswamp/sources/add.ts";
import { createSourceRemoveDeps } from "../src/libswamp/sources/remove.ts";
import {
  createSourceListDeps,
  sourceList,
} from "../src/libswamp/sources/list.ts";
import type {
  SourceListEvent,
  SourceModifyEvent,
} from "../src/libswamp/sources/source_events.ts";

await initializeLogging({});

const ctx = createLibSwampContext({});

async function git(cwd: string, ...args: string[]): Promise<void> {
  const { code } = await new Deno.Command("git", {
    args: [
      "-c",
      "user.name=test",
      "-c",
      "user.email=test@test.com",
      "-c",
      "commit.gpgsign=false",
      ...args,
    ],
    cwd,
    stdout: "null",
    stderr: "null",
  }).output();
  assertEquals(code, 0, `git ${args.join(" ")} failed`);
}

async function writeModel(dir: string): Promise<void> {
  await Deno.mkdir(dir, { recursive: true });
  await Deno.writeTextFile(
    join(dir, "m.ts"),
    'export const model = { type: "@r/m" };',
  );
}

interface Layout {
  root: string;
  ext: string;
  repo: string;
  worktree: string;
}

async function withLayout(fn: (l: Layout) => Promise<void>): Promise<void> {
  const tmp = await Deno.makeTempDir({ prefix: "swamp_4027_" });
  const root = await Deno.realPath(tmp);
  const ext = join(root, "ext");
  const repo = join(ext, "example");
  const worktree = join(root, "ext-wt");
  try {
    await writeModel(join(ext, "extensions", "models"));
    // Outside ext: a .. source resolved from the git root mounts this.
    await writeModel(join(root, "sibling", "extensions", "models"));
    await Deno.mkdir(repo, { recursive: true });
    await Deno.writeTextFile(join(repo, ".keep"), "");
    await git(ext, "init");
    await git(ext, "add", ".");
    await git(ext, "commit", "-m", "init");
    await git(ext, "worktree", "add", "--detach", worktree, "HEAD");
    await fn({ root, ext, repo, worktree });
  } finally {
    await new Deno.Command("git", {
      args: ["worktree", "remove", "--force", worktree],
      cwd: ext,
      stdout: "null",
      stderr: "null",
    }).output().catch(() => {});
    await Deno.remove(tmp, { recursive: true }).catch(() => {});
  }
}

async function add(repo: string, path: string): Promise<SourceModifyEvent> {
  const deps = await createSourceAddDeps(repo);
  let last: SourceModifyEvent | undefined;
  for await (const event of sourceAdd(ctx, deps, path)) last = event;
  return last!;
}

async function list(repo: string) {
  const deps = await createSourceListDeps(repo);
  let last: SourceListEvent | undefined;
  for await (const event of sourceList(ctx, deps)) last = event;
  if (last?.kind !== "completed") throw new Error("no completed event");
  return last.data.sources;
}

async function writeSources(repo: string, paths: string[]): Promise<void> {
  await Deno.writeTextFile(
    join(repo, ".swamp-sources.yaml"),
    `sources:\n${paths.map((p) => `  - path: ${p}\n`).join("")}`,
  );
}

Deno.test("relative sources: a nested repo adds direct-content and standard-layout paths", async () => {
  await withLayout(async ({ ext, repo }) => {
    assertEquals((await add(repo, "../extensions/models")).kind, "completed");
    assertEquals((await add(repo, "..")).kind, "completed");
    assertEquals(
      (await readSwampSources(repo))?.sources.map((s) => s.path),
      ["../extensions/models", ".."],
    );
    assertEquals(await resolveMountedSourceDirs(repo), [
      join(ext, "extensions", "models"),
    ]);
  });
});

Deno.test("relative sources: .. never mounts the parent of the git root", async () => {
  await withLayout(async ({ root, repo }) => {
    await writeSources(repo, [".."]);
    const mounted = await resolveMountedSourceDirs(repo);
    assertEquals(
      mounted.filter((dir) => dir.startsWith(join(root, "sibling"))),
      [],
    );
    const [entry] = await list(repo);
    assertEquals(entry.status, "valid");
    assertEquals(entry.expandedPaths, [join(root, "ext")]);
  });
});

Deno.test("relative sources: a linked worktree mounts its own copy of an in-tree source ahead of the main checkout's", async () => {
  await withLayout(async ({ ext, worktree }) => {
    const repo = join(worktree, "example");
    await writeSources(repo, ["../extensions/models"]);
    assertEquals(await resolveMountedSourceDirs(repo), [
      join(worktree, "extensions", "models"),
      join(ext, "extensions", "models"),
    ]);
  });
});

Deno.test("relative sources: a linked worktree adds and mounts a source only its branch has", async () => {
  await withLayout(async ({ worktree }) => {
    const repo = join(worktree, "example");
    await writeModel(join(repo, "branch-ext", "extensions", "models"));
    assertEquals((await add(repo, "branch-ext")).kind, "completed");
    assertEquals(await resolveMountedSourceDirs(repo), [
      join(repo, "branch-ext", "extensions", "models"),
    ]);
    const [entry] = await list(repo);
    assertEquals(entry.status, "valid");
    assertEquals(entry.expandedPaths, [join(repo, "branch-ext")]);
  });
});

Deno.test("relative sources: a linked worktree still mounts an untracked source only the main checkout has", async () => {
  await withLayout(async ({ ext, worktree }) => {
    const repo = join(worktree, "example");
    await writeModel(join(ext, "example", "vendor", "extensions", "models"));
    await writeSources(repo, ["vendor"]);
    assertEquals(await resolveMountedSourceDirs(repo), [
      join(ext, "example", "vendor", "extensions", "models"),
    ]);
    const [entry] = await list(repo);
    assertEquals(entry.status, "valid");
  });
});

Deno.test("relative sources: a linked worktree mounts a source outside the git tree from the main checkout", async () => {
  await withLayout(async ({ root, ext }) => {
    // One level deeper than the main checkout, so a worktree-relative ../..
    // reaches the decoy rather than the sibling.
    const worktree = join(root, "wts", "deep");
    await git(ext, "worktree", "add", "--detach", worktree, "HEAD");
    await writeModel(join(root, "wts", "sibling", "extensions", "models"));
    const repo = join(worktree, "example");
    await writeSources(repo, ["../../sibling"]);
    assertEquals(await resolveMountedSourceDirs(repo), [
      join(root, "sibling", "extensions", "models"),
    ]);
  });
});

Deno.test("relative sources: a git-root-relative path from an earlier release still loads and lists", async () => {
  await withLayout(async ({ ext, repo }) => {
    // Only resolves from the git root: <repo>/extensions/models is absent.
    await writeSources(repo, ["extensions/models"]);
    assertEquals(await resolveMountedSourceDirs(repo), [
      join(ext, "extensions", "models"),
    ]);
    const [entry] = await list(repo);
    assertEquals(entry.status, "valid");
    assertEquals(entry.expandedPaths, [join(ext, "extensions", "models")]);
    assertEquals(entry.resolvedKinds, ["models"]);
  });
});

Deno.test("relative sources: add does not record a git-root-relative path", async () => {
  await withLayout(async ({ repo }) => {
    assertEquals((await add(repo, "extensions/models")).kind, "error");
    assertEquals(await readSwampSources(repo), null);
  });
});

Deno.test("relative sources: removing a source in a linked worktree purges both its worktree and main-checkout paths", async () => {
  await withLayout(async ({ ext, worktree }) => {
    const repo = join(worktree, "example");
    const deps = await createSourceRemoveDeps(repo);
    assertEquals(await deps.expandPath("../extensions/models"), [
      join(ext, "extensions", "models"),
      join(worktree, "extensions", "models"),
    ]);
  });
});

Deno.test("relative sources: a linked worktree still mounts a source vendored as a submodule it has not initialised", async () => {
  await withLayout(async ({ root, ext }) => {
    const vendored = join(root, "vendored");
    await Deno.mkdir(vendored);
    await writeModel(join(vendored, "extensions", "models"));
    await git(vendored, "init");
    await git(vendored, "add", ".");
    await git(vendored, "commit", "-m", "init");
    await git(
      ext,
      "-c",
      "protocol.file.allow=always",
      "submodule",
      "add",
      vendored,
      "example/vendor-ext",
    );
    await git(ext, "commit", "-m", "vendor");
    const worktree = join(root, "wt-sub");
    await git(ext, "worktree", "add", "--detach", worktree, "HEAD");
    const repo = join(worktree, "example");
    await writeSources(repo, ["vendor-ext"]);
    // git worktree add leaves the submodule's folder empty
    assertEquals([...Deno.readDirSync(join(repo, "vendor-ext"))].length, 0);
    assertEquals(await resolveMountedSourceDirs(repo), [
      join(ext, "example", "vendor-ext", "extensions", "models"),
    ]);
    const [entry] = await list(repo);
    assertEquals(entry.status, "valid");
  });
});

Deno.test("relative sources: in a linked worktree source list shows every mounted copy, the worktree's first", async () => {
  await withLayout(async ({ ext, worktree }) => {
    const repo = join(worktree, "example");
    await writeSources(repo, ["../extensions/models"]);
    const [entry] = await list(repo);
    assertEquals(entry.status, "valid");
    assertEquals(entry.expandedPaths, [
      join(worktree, "extensions", "models"),
      join(ext, "extensions", "models"),
    ]);
  });
});
