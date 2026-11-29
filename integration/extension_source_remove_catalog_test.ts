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
import { ensureDir } from "@std/fs";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import { canonicalizePath } from "../src/infrastructure/persistence/canonicalize_path.ts";
import { ExtensionCatalogStore } from "../src/infrastructure/persistence/extension_catalog_store.ts";
import { swampPath } from "../src/infrastructure/persistence/paths.ts";
import { clearGitWorktreeCache } from "../src/infrastructure/persistence/git_worktree.ts";
import { createLibSwampContext } from "../src/libswamp/context.ts";
import {
  createSourceRemoveDeps,
  sourceRemove,
} from "../src/libswamp/sources/remove.ts";

await initializeLogging({});

const ctx = createLibSwampContext({});

async function withCatalogRepo(
  sources: string[],
  rowPaths: string[],
  fn: (repo: string, remaining: () => string[]) => Promise<void>,
): Promise<void> {
  const repo = await Deno.realPath(
    await Deno.makeTempDir({ prefix: "swamp_source_rm_" }),
  );
  clearGitWorktreeCache();
  await ensureDir(swampPath(repo));
  await Deno.writeTextFile(
    join(repo, ".swamp-sources.yaml"),
    `sources:\n${sources.map((p) => `  - path: "${p}"\n`).join("")}`,
  );
  const catalog = new ExtensionCatalogStore(
    swampPath(repo, "_extension_catalog.db"),
  );
  for (const [i, rel] of rowPaths.entries()) {
    const path = join(repo, ...rel.split("/"));
    await ensureDir(join(path, ".."));
    catalog.upsert({
      type_normalized: `@test/m${i}`,
      kind: "model",
      bundle_path: join(repo, ".swamp", "bundles", `m${i}.js`),
      source_path: canonicalizePath(path),
      version: "2026.01.01.1",
      description: "",
      extends_type: "",
      source_mtime: "",
    });
  }
  catalog.close();
  const remaining = () => {
    const store = new ExtensionCatalogStore(
      swampPath(repo, "_extension_catalog.db"),
    );
    try {
      return store.findAll().map((row) => row.source_path).sort();
    } finally {
      store.close();
    }
  };
  try {
    await fn(repo, remaining);
  } finally {
    clearGitWorktreeCache();
    if (Deno.build.os === "windows") {
      await Deno.remove(repo, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(repo, { recursive: true });
    }
  }
}

async function remove(repo: string, path: string): Promise<void> {
  const deps = await createSourceRemoveDeps(repo);
  let last;
  for await (const event of sourceRemove(ctx, deps, path)) last = event;
  assertEquals(last?.kind, "completed");
}

Deno.test("integration: source rm purges only its own catalog rows, not a folder that shares its name's prefix", async () => {
  await withCatalogRepo(
    ["ext"],
    [
      "ext/extensions/models/a.ts",
      "extensions/models/local.ts",
      "ext-two/extensions/models/b.ts",
    ],
    async (repo, remaining) => {
      await remove(repo, "ext");
      assertEquals(
        remaining(),
        [
          canonicalizePath(
            join(repo, "ext-two", "extensions", "models", "b.ts"),
          ),
          canonicalizePath(join(repo, "extensions", "models", "local.ts")),
        ].sort(),
      );
    },
  );
});

Deno.test("integration: source rm of a glob purges only the rows under its matches", async () => {
  await withCatalogRepo(
    ["exts/*"],
    [
      "exts/a/extensions/models/a.ts",
      "exts/b/extensions/models/b.ts",
      "exts/b-extra/m.ts",
      "exts-other/extensions/models/c.ts",
    ],
    async (repo, remaining) => {
      // a row whose folder is gone, beside a match the bare prefix exts/b takes
      await Deno.remove(join(repo, "exts", "b-extra"), { recursive: true });
      await remove(repo, "exts/*");
      assertEquals(
        remaining(),
        [
          canonicalizePath(join(repo, "exts", "b-extra", "m.ts")),
          canonicalizePath(
            join(repo, "exts-other", "extensions", "models", "c.ts"),
          ),
        ].sort(),
      );
    },
  );
});
