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
import { dirname, join } from "@std/path";
import "../src/domain/models/models.ts";
import { ExtensionLoader } from "../src/domain/extensions/extension_loader.ts";
import { modelKindAdapter } from "../src/domain/extensions/model_kind_adapter.ts";
import { modelRegistry } from "../src/domain/models/model.ts";
import type { DenoRuntime } from "../src/domain/runtime/deno_runtime.ts";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import { canonicalizePath } from "../src/infrastructure/persistence/canonicalize_path.ts";
import { ExtensionCatalogStore } from "../src/infrastructure/persistence/extension_catalog_store.ts";
import { ExtensionRepository } from "../src/infrastructure/persistence/extension_repository.ts";
import { clearGitWorktreeCache } from "../src/infrastructure/persistence/git_worktree.ts";
import { LockfileRepository } from "../src/infrastructure/persistence/lockfile_repository.ts";
import { swampPath } from "../src/infrastructure/persistence/paths.ts";
import { resolveMountedSourceDirs } from "../src/infrastructure/persistence/swamp_sources_repository.ts";

await initializeLogging({});

const testDenoRuntime: DenoRuntime = {
  ensureDeno: () => Promise.resolve(Deno.execPath()),
  getDenoEnv: () => Deno.env.toObject(),
};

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

function modelSource(type: string): string {
  return `// deno-lint-ignore no-explicit-any
const { z } = (globalThis as any).__swamp_zod;
export const model = {
  type: "${type}",
  version: "2026.01.01.1",
  methods: {
    get: { description: "get", arguments: z.object({}), execute: async () => ({}) },
  },
};
`;
}

Deno.test("integration: in a worktree both copies of a source index without a conflict, and the worktree copy holds the type", async () => {
  const root = await Deno.realPath(
    await Deno.makeTempDir({ prefix: "swamp_wt_catalog_" }),
  );
  const main = join(root, "main");
  const worktree = join(root, "wt");
  const type = `@test/wt-${crypto.randomUUID().slice(0, 8)}`;
  const probe = join("ext", "extensions", "models", "probe.ts");
  clearGitWorktreeCache();
  await ensureDir(dirname(join(main, probe)));
  await Deno.writeTextFile(join(main, probe), modelSource(type));
  await Deno.writeTextFile(
    join(main, ".swamp-sources.yaml"),
    "sources:\n  - path: ext\n",
  );
  await git(main, "init");
  await git(main, "add", ".");
  await git(main, "commit", "-m", "init");
  await git(main, "worktree", "add", "--detach", worktree, "HEAD");
  const modelsDir = join(worktree, "extensions", "models");
  await ensureDir(modelsDir);
  await ensureDir(swampPath(worktree));
  const catalog = new ExtensionCatalogStore(
    swampPath(worktree, "_extension_catalog.db"),
  );
  const index = async (mounted: string[]) => {
    const repository = new ExtensionRepository({
      catalog,
      lockfileRepository: await LockfileRepository.create(
        join(modelsDir, "upstream_extensions.json"),
      ),
      repoRoot: worktree,
      mountedSourceDirs: mounted,
    });
    await new ExtensionLoader(
      testDenoRuntime,
      modelKindAdapter,
      worktree,
      undefined,
      repository,
    ).buildIndex(modelsDir, { additionalDirs: mounted, indexOnly: true });
  };
  const typeOf = (path: string) =>
    catalog.findBySourcePath(canonicalizePath(path))?.type_normalized;
  try {
    await index([join(main, "ext", "extensions", "models")]);
    assertEquals(typeOf(join(main, probe)), type);

    const mounted = await resolveMountedSourceDirs(worktree);
    assertEquals(mounted, [
      join(worktree, "ext", "extensions", "models"),
      join(main, "ext", "extensions", "models"),
    ]);
    await index(mounted);
    assertEquals(typeOf(join(worktree, probe)), type);
    // a later mount's row keeps its file but gives up the type
    assertEquals(typeOf(join(main, probe)) ?? "", "");
  } finally {
    catalog.close();
    clearGitWorktreeCache();
    modelRegistry.invalidateType(type);
    await new Deno.Command("git", {
      args: ["worktree", "remove", "--force", worktree],
      cwd: main,
      stdout: "null",
      stderr: "null",
    }).output().catch(() => {});
    if (Deno.build.os === "windows") {
      await Deno.remove(root, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(root, { recursive: true });
    }
  }
});
