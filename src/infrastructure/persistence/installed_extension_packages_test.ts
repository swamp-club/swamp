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
import {
  MAX_INVENTORY_BUNDLE_BYTES,
  readInstalledExtensionInventory,
  readLocalExtensionInventory,
} from "./installed_extension_packages.ts";
import { bundleNamespace, extensionInstallRoots, swampPath } from "./paths.ts";

async function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await Deno.realPath(
    await Deno.makeTempDir({ prefix: "swamp-ext-packages-test-" }),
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

const NPM_CACHE = "../../.swamp/deno-cache/npm/registry.npmjs.org";
const SOURCE = `import { join } from "jsr:@std/path@1.1.4";
import lodash from "npm:lodash@4.17.21";
export const model = { join, lodash };
`;
const BUNDLE = [
  "// deno:https://jsr.io/@std/path/1.1.4/join.ts",
  "var a;",
  "// deno:https://jsr.io/@std/internal/1.0.14/os.ts",
  "var b;",
  `// ${NPM_CACHE}/lodash/4.17.21/lodash.js`,
  "var c;",
  "// extensions/models/thing.ts",
  "var d;",
].join("\n");

async function installFixture(repoDir: string, name: string) {
  const { extensionRoot, bundleRoots } = extensionInstallRoots(repoDir, name);
  await write(join(extensionRoot, "manifest.yaml"), "name: x\n");
  await write(join(extensionRoot, "models", "thing.ts"), SOURCE);
  await write(
    join(extensionRoot, "models", "thing_test.ts"),
    'import "jsr:@std/assert@1.0.0";',
  );
  const models = bundleRoots.find((r) => r.sourceKind === "models")!;
  await write(join(models.live, "thing.js"), BUNDLE);
  return { extensionRoot, modelsBundleDir: models.live };
}

Deno.test("readInstalledExtensionInventory: reads bundled packages and direct imports from disk", async () => {
  await withTempDir(async (repoDir) => {
    await installFixture(repoDir, "@acme/thing");
    const inv = await readInstalledExtensionInventory(repoDir, "@acme/thing");
    assertEquals(inv?.completeness, "complete");
    assertEquals(inv?.packages, [
      {
        registry: "jsr",
        name: "@std/internal",
        version: "1.0.14",
        direct: false,
      },
      { registry: "jsr", name: "@std/path", version: "1.1.4", direct: true },
      { registry: "npm", name: "lodash", version: "4.17.21", direct: true },
    ]);
  });
});

Deno.test("readInstalledExtensionInventory: a missing bundle is reported, not an empty list", async () => {
  await withTempDir(async (repoDir) => {
    const { modelsBundleDir } = await installFixture(repoDir, "@acme/thing");
    await Deno.remove(modelsBundleDir, { recursive: true });
    const inv = await readInstalledExtensionInventory(repoDir, "@acme/thing");
    assertEquals(inv?.completeness, "bundle-missing");
  });
});

Deno.test("readInstalledExtensionInventory: an oversized bundle is unreadable", async () => {
  await withTempDir(async (repoDir) => {
    const { modelsBundleDir } = await installFixture(repoDir, "@acme/thing");
    const big = join(modelsBundleDir, "big.js");
    const file = await Deno.open(big, { write: true, create: true });
    await file.truncate(MAX_INVENTORY_BUNDLE_BYTES + 1);
    file.close();
    const inv = await readInstalledExtensionInventory(repoDir, "@acme/thing");
    assertEquals(inv?.completeness, "bundle-unreadable");
  });
});

Deno.test("readInstalledExtensionInventory: a symlinked bundle is not followed", async () => {
  if (Deno.build.os === "windows") return;
  await withTempDir(async (repoDir) => {
    const { modelsBundleDir } = await installFixture(repoDir, "@acme/thing");
    const outside = join(repoDir, "outside.js");
    await write(outside, `// ${NPM_CACHE}/evil/1.0.0/x.js\nvar e;`);
    await Deno.symlink(outside, join(modelsBundleDir, "link.js"), {
      type: "file",
    });
    const inv = await readInstalledExtensionInventory(repoDir, "@acme/thing");
    assertEquals(inv?.packages.some((p) => p.name === "evil"), false);
  });
});

Deno.test("readInstalledExtensionInventory: a name that leaves the install root is refused", async () => {
  await withTempDir(async (repoDir) => {
    assertEquals(
      await readInstalledExtensionInventory(repoDir, "../../outside"),
      null,
    );
  });
});

Deno.test("readInstalledExtensionInventory: a kept dependency-audit record adds locked", async () => {
  await withTempDir(async (repoDir) => {
    const { extensionRoot } = await installFixture(repoDir, "@acme/thing");
    await write(
      join(extensionRoot, "dependency-audit.json"),
      JSON.stringify({
        recordVersion: 2,
        bundleFormat: 1,
        bundles: {},
        dependencies: [{
          registry: "npm",
          name: "lodash",
          spec: "4.17.21",
          version: "4.17.21",
          from: "exact",
          locked: true,
          writtenAs: ["npm:lodash@4.17.21"],
        }],
        unaudited: [],
      }),
    );
    const inv = await readInstalledExtensionInventory(repoDir, "@acme/thing");
    assertEquals(
      inv?.packages.find((p) => p.name === "lodash")?.locked,
      true,
    );
  });
});

Deno.test("readInstalledExtensionInventory: an extension with no code is complete with no packages", async () => {
  await withTempDir(async (repoDir) => {
    const { extensionRoot } = extensionInstallRoots(repoDir, "@acme/docs");
    await write(join(extensionRoot, "manifest.yaml"), "name: x\n");
    const inv = await readInstalledExtensionInventory(repoDir, "@acme/docs");
    assertEquals(inv?.completeness, "complete");
    assertEquals(inv?.packages, []);
  });
});

Deno.test("readLocalExtensionInventory: reads the repository's own extension code", async () => {
  await withTempDir(async (repoDir) => {
    const modelsDir = join(repoDir, "extensions", "models");
    await write(join(modelsDir, "thing.ts"), SOURCE);
    await write(
      join(
        swampPath(repoDir, "bundles", bundleNamespace(modelsDir, repoDir)),
        "thing.js",
      ),
      BUNDLE,
    );
    const inv = await readLocalExtensionInventory(
      repoDir,
      new Map([["models", [modelsDir]]]),
    );
    assertEquals(inv.completeness, "complete");
    assertEquals(inv.packages.map((p) => p.name), [
      "@std/internal",
      "@std/path",
      "lodash",
    ]);
  });
});

Deno.test("readInstalledExtensionInventory: an extension removed from disk is not installed", async () => {
  await withTempDir(async (repoDir) => {
    const { extensionRoot } = await installFixture(repoDir, "@acme/thing");
    await Deno.remove(extensionRoot, { recursive: true });
    const inv = await readInstalledExtensionInventory(repoDir, "@acme/thing");
    assertEquals(inv?.completeness, "not-installed");
    // its built bundles are still in the cache
    assertEquals(inv?.packages, []);
  });
});

Deno.test("readInstalledExtensionInventory: bundles are read even when their sources are gone", async () => {
  await withTempDir(async (repoDir) => {
    const { extensionRoot } = await installFixture(repoDir, "@acme/thing");
    await Deno.remove(join(extensionRoot, "models"), { recursive: true });
    const inv = await readInstalledExtensionInventory(repoDir, "@acme/thing");
    assertEquals(inv?.packages.map((p) => p.name), [
      "@std/internal",
      "@std/path",
      "lodash",
    ]);
  });
});
