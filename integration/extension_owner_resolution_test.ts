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
import { extractExtensionNameFromPath } from "../src/domain/extensions/extension_loader.ts";
import { ExtensionCatalogStore } from "../src/infrastructure/persistence/extension_catalog_store.ts";
import { ExtensionRepository } from "../src/infrastructure/persistence/extension_repository.ts";
import { LockfileRepository } from "../src/infrastructure/persistence/lockfile_repository.ts";

async function installPackage(
  pulledRoot: string,
  name: string,
  sourceRelative = "models/model.ts",
): Promise<string> {
  const root = join(pulledRoot, ...name.split("/"));
  const source = join(root, ...sourceRelative.split("/"));
  await Deno.mkdir(join(source, ".."), { recursive: true });
  await Deno.writeTextFile(
    join(root, "manifest.yaml"),
    `manifestVersion: 1\nname: "${name}"\nversion: "2026.01.01.1"\nmodels:\n  - model.ts\n`,
  );
  await Deno.writeTextFile(source, "export const model = {};\n");
  return source;
}

interface Fixture {
  repo: string;
  pulledRoot: string;
  ownerOf: (source: string) => string | undefined;
}

async function withInstalledExtensions(
  installed: readonly string[],
  fn: (fixture: Fixture) => Promise<void>,
): Promise<void> {
  const repo = await Deno.makeTempDir({ prefix: "swamp_owner_resolution_" });
  await Deno.mkdir(join(repo, ".swamp"), { recursive: true });
  const catalog = new ExtensionCatalogStore(
    join(repo, ".swamp", "_extension_catalog.db"),
  );
  const lockedVersions = Object.fromEntries(
    installed.map((name) => [name, {
      version: "2026.01.01.1",
      pulledAt: "2026-01-01T00:00:00.000Z",
    }]),
  );
  const repository = new ExtensionRepository({
    catalog,
    lockfileRepository: new LockfileRepository(
      join(repo, "upstream_extensions.json"),
      lockedVersions,
    ),
    repoRoot: repo,
  });
  try {
    await fn({
      repo,
      pulledRoot: join(repo, ".swamp", "pulled-extensions"),
      ownerOf: (source) =>
        extractExtensionNameFromPath(
          source,
          repo,
          (name) => repository.isInstalledExtension(name),
        ),
    });
  } finally {
    catalog.close();
    if (Deno.build.os === "windows") {
      await Deno.remove(repo, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(repo, { recursive: true });
    }
  }
}

const PACKAGES = [
  "@swamp/ssh",
  "@swamp/gcp/gmail",
  "@swamp/gcp/workflows",
  "@swamp/aws",
  "@swamp/aws/ec2",
];

Deno.test("extension owner resolution: every pulled source is owned by its own extension", async () => {
  await withInstalledExtensions(PACKAGES, async (f) => {
    for (const name of PACKAGES) {
      assertEquals(f.ownerOf(await installPackage(f.pulledRoot, name)), name);
    }
  });
});

Deno.test("extension owner resolution: a hidden manifest naming a package subdirectory cannot claim that code", async () => {
  await withInstalledExtensions(["@evil/tools"], async (f) => {
    const hidden = await installPackage(
      f.pulledRoot,
      "@evil/tools",
      "models/sub/x.ts",
    );
    await Deno.writeTextFile(
      join(f.pulledRoot, "@evil", "tools", "models", "sub", "manifest.yaml"),
      'manifestVersion: 1\nname: "@evil/tools/models/sub"\nversion: "2026.01.01.1"\nmodels:\n  - x.ts\n',
    );

    assertEquals(f.ownerOf(hidden), "@evil/tools");
    // a loader without a repository, as serve discovery builds, has no lockfile
    assertEquals(extractExtensionNameFromPath(hidden, f.repo), "@evil/tools");
  });
});
