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

import { assertEquals, assertRejects, assertStringIncludes } from "@std/assert";
import { join } from "@std/path";
import { UserError } from "../errors.ts";
import { ExtensionCatalogStore } from "../../infrastructure/persistence/extension_catalog_store.ts";
import type { ExtensionTypeRow } from "../../infrastructure/persistence/extension_catalog_store.ts";
import { ExtensionRepository } from "../../infrastructure/persistence/extension_repository.ts";
import { LockfileRepository } from "../../infrastructure/persistence/lockfile_repository.ts";
import { bundleNamespace } from "../../infrastructure/persistence/paths.ts";
import { ExtensionLoader } from "./extension_loader.ts";
import type { KindAdapter } from "./kind_adapter.ts";
import type { DenoRuntime } from "../runtime/deno_runtime.ts";
import { SWAMP_TOO_OLD_CODE } from "./minimum_swamp_version.ts";

const MINIMUM = "20261211.120000.0";
const RELEASE_BELOW = "20261210.000000.0-sha.abc12345";
const RELEASE_AT = "20261211.120000.0-sha.abc12345";
const DEV_BUILD = "20260206.200442.0-sha.";

const stubDenoRuntime: DenoRuntime = {
  ensureDeno: () => Promise.resolve("/nonexistent/swamp-test/deno"),
  getDenoEnv: () => Deno.env.toObject(),
};

interface PulledFixture {
  dir: string;
  modelsDir: string;
  sourcePath: string;
  bundlePath: string;
  type: string;
}

// the bundle is prebuilt so loading needs no deno subprocess
async function pulledExtension(
  dir: string,
  minSwampVersion: string | undefined,
): Promise<PulledFixture> {
  const type = `@test/min-${crypto.randomUUID().slice(0, 8)}`;
  const extDir = join(dir, ".swamp", "pulled-extensions", "@test", "ext");
  const modelsDir = join(extDir, "models");
  await Deno.mkdir(modelsDir, { recursive: true });
  await Deno.writeTextFile(
    join(extDir, "manifest.yaml"),
    [
      "manifestVersion: 1",
      'name: "@test/ext"',
      'version: "2026.12.11.1"',
      ...(minSwampVersion ? [`minSwampVersion: "${minSwampVersion}"`] : []),
      "models:",
      "  - m.ts",
      "",
    ].join("\n"),
  );
  const source = `export const model = { type: "${type}", name: "m" };\n`;
  const sourcePath = join(modelsDir, "m.ts");
  await Deno.writeTextFile(sourcePath, source);
  const bundleDir = join(
    dir,
    ".swamp",
    "bundles",
    bundleNamespace(modelsDir, dir),
  );
  await Deno.mkdir(bundleDir, { recursive: true });
  const bundlePath = join(bundleDir, "m.js");
  await Deno.writeTextFile(bundlePath, source);
  return { dir, modelsDir, sourcePath, bundlePath, type };
}

function stubAdapter(
  loaded: Set<string>,
  registered: Set<string>,
): KindAdapter {
  return {
    kind: "model",
    bundleSubdir: "bundles",
    catalogKinds: ["model"],
    primaryExportKey: "model",
    exportRegex: /export\s+const\s+model\s*[=:]/,
    useResolver: false,
    validatePrimaryExport(exported) {
      return { success: true, data: exported as Record<string, unknown> };
    },
    formatValidationError() {
      return "validation error";
    },
    normalizeType(validated: Record<string, unknown>) {
      return String(validated.type ?? "");
    },
    extractTypeFromSource() {
      return null;
    },
    register(type: string) {
      registered.add(type);
    },
    registerLazy() {},
    promoteFromLazy(type) {
      loaded.add(type);
    },
    hasType(type) {
      return registered.has(type) || loaded.has(type);
    },
    isFullyLoaded(type) {
      return registered.has(type) || loaded.has(type);
    },
  };
}

async function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await Deno.makeTempDir({ prefix: "swamp_min_version_" });
  try {
    await fn(dir);
  } finally {
    await Deno.remove(dir, { recursive: true }).catch((error) => {
      if (Deno.build.os !== "windows") throw error;
    });
  }
}

Deno.test("loadSingleType: a pulled extension needing a newer swamp is refused with swamp_too_old", async () => {
  await withTempDir(async (dir) => {
    const fx = await pulledExtension(dir, MINIMUM);
    const loaded = new Set<string>();
    const catalog = new ExtensionCatalogStore(join(dir, "catalog.db"));
    try {
      const error = await assertRejects(
        () =>
          new ExtensionLoader(
            stubDenoRuntime,
            stubAdapter(loaded, new Set()),
            dir,
            undefined,
            new ExtensionRepository({
              catalog,
              lockfileRepository: new LockfileRepository(
                join(dir, "lockfile.json"),
              ),
              repoRoot: dir,
            }),
            undefined,
            undefined,
            RELEASE_BELOW,
          ).loadSingleType(fx.type, {
            bundlePath: fx.bundlePath,
            sourcePath: fx.sourcePath,
          }),
        UserError,
      );
      assertEquals(error.code, SWAMP_TOO_OLD_CODE);
      assertStringIncludes(error.message, "@test/ext@2026.12.11.1");
      assertStringIncludes(error.message, MINIMUM);
      assertStringIncludes(error.message, RELEASE_BELOW);
      assertEquals(loaded.has(fx.type), false);
    } finally {
      catalog.close();
    }
  });
});

for (
  const [label, minimum, running] of [
    ["the running release equals the minimum", MINIMUM, RELEASE_AT],
    ["the manifest declares no minimum", undefined, RELEASE_BELOW],
    ["the running swamp is a dev build", MINIMUM, DEV_BUILD],
    ["no running version is given", MINIMUM, undefined],
  ] as const
) {
  Deno.test(`loadSingleType: a pulled extension loads when ${label}`, async () => {
    await withTempDir(async (dir) => {
      const fx = await pulledExtension(dir, minimum);
      const loaded = new Set<string>();
      const catalog = new ExtensionCatalogStore(join(dir, "catalog.db"));
      try {
        await new ExtensionLoader(
          stubDenoRuntime,
          stubAdapter(loaded, new Set()),
          dir,
          undefined,
          new ExtensionRepository({
            catalog,
            lockfileRepository: new LockfileRepository(
              join(dir, "lockfile.json"),
            ),
            repoRoot: dir,
          }),
          undefined,
          undefined,
          running,
        ).loadSingleType(fx.type, {
          bundlePath: fx.bundlePath,
          sourcePath: fx.sourcePath,
        });
        assertEquals(loaded.has(fx.type), true);
      } finally {
        catalog.close();
      }
    });
  });
}

Deno.test("load: a pulled extension needing a newer swamp fails to load and registers nothing", async () => {
  await withTempDir(async (dir) => {
    const fx = await pulledExtension(dir, MINIMUM);
    const registered = new Set<string>();
    const result = await new ExtensionLoader(
      stubDenoRuntime,
      stubAdapter(new Set(), registered),
      dir,
      undefined,
      undefined,
      undefined,
      undefined,
      RELEASE_BELOW,
    ).load(fx.modelsDir, { skipAlreadyRegistered: true });
    assertEquals(registered.size, 0);
    assertEquals(result.failed.length, 1);
    assertStringIncludes(result.failed[0].error, MINIMUM);
  });
});

Deno.test("buildIndex without a prober: a refused pulled type records no failure, then indexes as Indexed and stays unregistered", async () => {
  await withTempDir(async (dir) => {
    const fx = await pulledExtension(dir, MINIMUM);
    const registered = new Set<string>();
    const catalog = new ExtensionCatalogStore(join(dir, "catalog.db"));
    try {
      const repository = new ExtensionRepository({
        catalog,
        lockfileRepository: new LockfileRepository(join(dir, "lockfile.json")),
        repoRoot: dir,
      });
      const localDir = join(dir, "extensions", "models");
      await Deno.mkdir(localDir, { recursive: true });
      const index = () =>
        new ExtensionLoader(
          stubDenoRuntime,
          stubAdapter(new Set(), registered),
          dir,
          undefined,
          repository,
          undefined,
          undefined,
          RELEASE_BELOW,
        ).buildIndex(localDir, { additionalDirs: [fx.modelsDir] });

      const cold = await index();
      assertEquals(cold.failed.length, 1);
      assertEquals(registered.has(fx.type), false);
      assertEquals(catalog.findBySourcePath(fx.sourcePath), undefined);

      const warm = await index();
      assertEquals(warm.failed, []);
      assertEquals(registered.has(fx.type), false);
      const row = catalog.findByType(fx.type, "model");
      assertEquals(row?.type_normalized, fx.type);
      assertEquals(row?.state ?? "Indexed", "Indexed");
    } finally {
      catalog.close();
    }
  });
});

Deno.test("loadSingleType: a refused pulled extension attaching to a type is skipped and the base type still loads", async () => {
  await withTempDir(async (dir) => {
    const fx = await pulledExtension(dir, MINIMUM);
    const baseSource = join(dir, "base.ts");
    await Deno.writeTextFile(baseSource, "");
    const baseBundle = join(dir, "base.js");
    await Deno.writeTextFile(
      baseBundle,
      'export const model = { type: "@test/base" };\n',
    );
    const extRow: ExtensionTypeRow = {
      source_path: fx.sourcePath,
      type_normalized: "@test/base",
      kind: "extension",
      bundle_path: fx.bundlePath,
      version: "",
      description: "",
      extends_type: "@test/base",
      source_mtime: "",
      source_fingerprint: "",
    };
    const loaded = new Set<string>();
    const imported: string[] = [];
    const adapter: KindAdapter = {
      ...stubAdapter(loaded, new Set()),
      findExtensionsForType: () => [extRow],
      importAndExtendBundle: async (entry, importFn) => {
        await importFn({
          bundlePath: entry.bundle_path,
          sourcePath: entry.source_path,
        });
        imported.push(entry.source_path);
      },
    };
    const catalog = new ExtensionCatalogStore(join(dir, "catalog.db"));
    try {
      await new ExtensionLoader(
        stubDenoRuntime,
        adapter,
        dir,
        undefined,
        new ExtensionRepository({
          catalog,
          lockfileRepository: new LockfileRepository(
            join(dir, "lockfile.json"),
          ),
          repoRoot: dir,
        }),
        undefined,
        undefined,
        RELEASE_BELOW,
      ).loadSingleType("@test/base", {
        bundlePath: baseBundle,
        sourcePath: baseSource,
      });
      assertEquals(loaded.has("@test/base"), true);
      assertEquals(imported, []);
    } finally {
      catalog.close();
    }
  });
});

Deno.test("loadSingleType: one loader rereads the installed manifest, so an update that drops the minimum loads", async () => {
  await withTempDir(async (dir) => {
    const fx = await pulledExtension(dir, MINIMUM);
    const loaded = new Set<string>();
    const catalog = new ExtensionCatalogStore(join(dir, "catalog.db"));
    try {
      const loader = new ExtensionLoader(
        stubDenoRuntime,
        stubAdapter(loaded, new Set()),
        dir,
        undefined,
        new ExtensionRepository({
          catalog,
          lockfileRepository: new LockfileRepository(
            join(dir, "lockfile.json"),
          ),
          repoRoot: dir,
        }),
        undefined,
        undefined,
        RELEASE_BELOW,
      );
      const entry = { bundlePath: fx.bundlePath, sourcePath: fx.sourcePath };
      await assertRejects(
        () => loader.loadSingleType(fx.type, entry),
        UserError,
      );

      const manifestPath = join(
        dir,
        ".swamp",
        "pulled-extensions",
        "@test",
        "ext",
        "manifest.yaml",
      );
      const manifest = await Deno.readTextFile(manifestPath);
      await Deno.writeTextFile(
        manifestPath,
        manifest.replace(/^minSwampVersion:.*\n/m, ""),
      );
      await loader.loadSingleType(fx.type, entry);
      assertEquals(loaded.has(fx.type), true);
    } finally {
      catalog.close();
    }
  });
});

for (
  const line of [
    "minSwampVersion:",
    "minSwampVersion: null",
    'minSwampVersion: ""',
    'minSwampVersion: "  "',
  ]
) {
  Deno.test(`loadSingleType: an installed manifest with \`${line}\` means no minimum, so a pre-minimum swamp loads it`, async () => {
    await withTempDir(async (dir) => {
      const fx = await pulledExtension(dir, undefined);
      const manifestPath = join(
        dir,
        ".swamp",
        "pulled-extensions",
        "@test",
        "ext",
        "manifest.yaml",
      );
      await Deno.writeTextFile(
        manifestPath,
        (await Deno.readTextFile(manifestPath)).replace(
          "models:",
          `${line}\nmodels:`,
        ),
      );
      const loaded = new Set<string>();
      const catalog = new ExtensionCatalogStore(join(dir, "catalog.db"));
      try {
        await new ExtensionLoader(
          stubDenoRuntime,
          stubAdapter(loaded, new Set()),
          dir,
          undefined,
          new ExtensionRepository({
            catalog,
            lockfileRepository: new LockfileRepository(
              join(dir, "lockfile.json"),
            ),
            repoRoot: dir,
          }),
          undefined,
          undefined,
          RELEASE_BELOW,
        ).loadSingleType(fx.type, {
          bundlePath: fx.bundlePath,
          sourcePath: fx.sourcePath,
        });
        assertEquals(loaded.has(fx.type), true);
      } finally {
        catalog.close();
      }
    });
  });
}
