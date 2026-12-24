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

import {
  assertEquals,
  assertNotEquals,
  assertRejects,
  assertStrictEquals,
  assertStringIncludes,
} from "@std/assert";
import { configure, type LogRecord, reset } from "@logtape/logtape";
import { withMockedCommand } from "@swamp-club/swamp-testing";
import { join } from "@std/path";
import { toFileUrl } from "@std/path";
import {
  findStaleFiles,
  type FreshnessCatalog,
  MAX_SOURCE_MODULES,
} from "./bundle_freshness.ts";
import { ExtensionCatalogStore } from "../../infrastructure/persistence/extension_catalog_store.ts";
import type { ExtensionTypeRow } from "../../infrastructure/persistence/extension_catalog_store.ts";
import { canonicalizePath } from "../../infrastructure/persistence/canonicalize_path.ts";
import { bundleNamespace } from "../../infrastructure/persistence/paths.ts";
import { bundleImportUrl, ExtensionLoader } from "./extension_loader.ts";
import { loadedBundleCounts } from "./loaded_bundles.ts";
import { ProcessRuntime } from "../../infrastructure/runtime/process_runtime.ts";
import { webhookKindAdapter } from "./webhook_kind_adapter.ts";
import type { KindAdapter } from "./kind_adapter.ts";
import {
  type BundleProber,
  type BundleProbeRequest,
  type BundleProbeResult,
  ProbeFailedError,
} from "./bundle_prober.ts";
import { ValidationError } from "./validation_error.ts";
import { UserError } from "../errors.ts";
import { ExtensionRepository } from "../../infrastructure/persistence/extension_repository.ts";
import { LockfileRepository } from "../../infrastructure/persistence/lockfile_repository.ts";
import type { DenoRuntime } from "../runtime/deno_runtime.ts";
import type {
  ModuleGraphReaderFactory,
  SourceModuleGraph,
} from "./extension_source_graph.ts";
import {
  clearAttachedExtensions,
  modelKindAdapter,
} from "./model_kind_adapter.ts";
import { modelRegistry } from "../models/model.ts";
import {
  getExtensionLoadWarnings,
  resetExtensionLoadWarnings,
} from "../../infrastructure/logging/extension_load_warnings.ts";

Deno.test("bundleImportUrl: identical content produces the same URL", async () => {
  const js = 'export const v = "V1";\n';
  const first = await bundleImportUrl("/tmp/bundle.js", js, "abc");
  const second = await bundleImportUrl("/tmp/bundle.js", js, "abc");
  assertEquals(first, second);
});

Deno.test("bundleImportUrl: different content produces a different URL", async () => {
  const v1 = await bundleImportUrl(
    "/tmp/bundle.js",
    'export const v = "V1";\n',
  );
  const v2 = await bundleImportUrl(
    "/tmp/bundle.js",
    'export const v = "V2";\n',
  );
  assertNotEquals(v1, v2);
});

Deno.test("bundleImportUrl: includes fp= when a fingerprint is given", async () => {
  const url = await bundleImportUrl("/tmp/bundle.js", "export {};\n", "abc123");
  assertStringIncludes(url, "?fp=abc123&h=");
});

Deno.test("bundleImportUrl: omits fp= when the fingerprint is empty", async () => {
  const url = await bundleImportUrl("/tmp/bundle.js", "export {};\n", "");
  assertEquals(url.includes("fp="), false);
  assertStringIncludes(url, "?h=");
});

Deno.test("importBundleByPath: unchanged bundle reuses the cached module", async () => {
  const dir = await Deno.makeTempDir({ prefix: "swamp_import_reuse_" });
  try {
    const bundlePath = join(dir, "reuse.js");
    await Deno.writeTextFile(bundlePath, 'export const v = "V1";\n');
    const loader = new ExtensionLoader(
      stubDenoRuntime,
      makeStubAdapter(new Set()),
      dir,
    );
    const paths = { bundlePath, sourcePath: join(dir, "reuse.ts") };

    const first = await loader.importBundleByPath(paths);
    const second = await loader.importBundleByPath(paths);

    assertStrictEquals(second, first);
  } finally {
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
});

Deno.test("importBundleByPath: counts each version it loads, and an unchanged one once", async () => {
  const dir = await Deno.makeTempDir({ prefix: "swamp_import_count_" });
  try {
    const bundlePath = join(dir, "count.js");
    const loader = new ExtensionLoader(
      stubDenoRuntime,
      makeStubAdapter(new Set()),
      dir,
    );
    const paths = { bundlePath, sourcePath: join(dir, "count.ts") };
    await new ProcessRuntime("bundle-count").run(async () => {
      await Deno.writeTextFile(bundlePath, 'export const v = "V1";\n');
      await loader.importBundleByPath(paths);
      await loader.importBundleByPath(paths);
      assertEquals(loadedBundleCounts(), { loaded: 1, replaced: 0 });

      await Deno.writeTextFile(bundlePath, 'export const v = "V2";\n');
      await loader.importBundleByPath(paths);
      assertEquals(loadedBundleCounts(), { loaded: 2, replaced: 1 });
    });
  } finally {
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
});

Deno.test("importBundleByPath: changed bundle imports the new code", async () => {
  const dir = await Deno.makeTempDir({ prefix: "swamp_import_change_" });
  try {
    const bundlePath = join(dir, "change.js");
    await Deno.writeTextFile(bundlePath, 'export const v = "V1";\n');
    const loader = new ExtensionLoader(
      stubDenoRuntime,
      makeStubAdapter(new Set()),
      dir,
    );
    const paths = { bundlePath, sourcePath: join(dir, "change.ts") };

    const v1 = await loader.importBundleByPath(paths);
    assertEquals(v1.v, "V1");

    await Deno.writeTextFile(bundlePath, 'export const v = "V2";\n');
    const v2 = await loader.importBundleByPath(paths);
    assertEquals(v2.v, "V2");

    await Deno.writeTextFile(bundlePath, 'export const v = "V1";\n');
    const v1Again = await loader.importBundleByPath(paths);
    assertStrictEquals(v1Again, v1);
  } finally {
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
});

class StubCatalog implements FreshnessCatalog {
  findByKind(): ExtensionTypeRow[] {
    return [];
  }
  removeByRawSourcePath(): void {}
  findSourceModules(): undefined {
    return undefined;
  }
  deleteSourceModules(): void {}
  isSourceGraphPending(): boolean {
    return false;
  }
}

const discoverExcludingTestFiles = async (dir: string): Promise<string[]> => {
  const out: string[] = [];
  for await (const entry of Deno.readDir(dir)) {
    if (
      entry.isFile && entry.name.endsWith(".ts") &&
      !entry.name.endsWith("_test.ts")
    ) {
      out.push(entry.name);
    }
  }
  return out.sort();
};

const discoverIncludingTestFiles = async (dir: string): Promise<string[]> => {
  const out: string[] = [];
  for await (const entry of Deno.readDir(dir)) {
    if (entry.isFile && entry.name.endsWith(".ts")) {
      out.push(entry.name);
    }
  }
  return out.sort();
};

Deno.test("discovery: _test.ts files excluded from local dir discovery", async () => {
  const dir = await Deno.makeTempDir({ prefix: "swamp_discover_local_" });
  try {
    await Deno.writeTextFile(
      join(dir, "my_model.ts"),
      "export const model = {};",
    );
    await Deno.writeTextFile(
      join(dir, "my_model_test.ts"),
      "import { model } from './my_model.ts';",
    );

    const stale = await findStaleFiles({
      modelsDir: dir,
      catalog: new StubCatalog(),
      discoverFiles: discoverExcludingTestFiles,
      kinds: ["model"],
    });

    assertEquals(
      stale.map((s) => s.relativePath),
      ["my_model.ts"],
      "_test.ts files must be excluded from local dir discovery",
    );
  } finally {
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
});

Deno.test("discovery: _test.ts files included from additional dir discovery", async () => {
  const localDir = await Deno.makeTempDir({
    prefix: "swamp_discover_adl_local_",
  });
  const pulledDir = await Deno.makeTempDir({
    prefix: "swamp_discover_adl_pulled_",
  });
  try {
    await Deno.writeTextFile(
      join(localDir, "local_model.ts"),
      "export const model = {};",
    );
    await Deno.writeTextFile(
      join(localDir, "local_model_test.ts"),
      "import { model } from './local_model.ts';",
    );
    await Deno.writeTextFile(
      join(pulledDir, "docker_image_test.ts"),
      "export const model = {};",
    );

    const additionalSet = new Set([pulledDir]);
    const stale = await findStaleFiles({
      modelsDir: localDir,
      additionalDirs: [pulledDir],
      catalog: new StubCatalog(),
      discoverFiles: (d) =>
        additionalSet.has(d)
          ? discoverIncludingTestFiles(d)
          : discoverExcludingTestFiles(d),
      kinds: ["model"],
    });

    const found = stale.map((s) => s.relativePath).sort();
    assertEquals(
      found,
      ["docker_image_test.ts", "local_model.ts"],
      "_test.ts must be excluded from local dir but included from additional (pulled/source) dirs",
    );
  } finally {
    await Deno.remove(localDir, { recursive: true }).catch(() => {});
    await Deno.remove(pulledDir, { recursive: true }).catch(() => {});
  }
});

Deno.test("fingerprint URL guard: distinct fingerprints produce distinct URLs", async () => {
  const js = "export {};\n";

  const url1 = await bundleImportUrl("/tmp/bundle.js", js, "fp-aaa");
  const url2 = await bundleImportUrl("/tmp/bundle.js", js, "fp-bbb");
  const url3 = await bundleImportUrl("/tmp/bundle.js", js, "");
  const url4 = await bundleImportUrl("/tmp/bundle.js", js, undefined);

  assertStringIncludes(url1, "?fp=fp-aaa");
  assertStringIncludes(url2, "?fp=fp-bbb");
  assertNotEquals(url1, url2);
  assertEquals(url3.includes("fp="), false);
  assertEquals(url4, url3);
});

Deno.test("findStaleFiles: BundleBuildFailed entries for missing sources are preserved in catalog", async () => {
  const dir = await Deno.makeTempDir({ prefix: "swamp_stale_bbf_" });
  try {
    const dbPath = join(dir, "catalog.db");
    const catalog = new ExtensionCatalogStore(dbPath);
    try {
      const existingSource = join(dir, "valid_model.ts");
      const deletedSource = join(dir, "deleted_model.ts");
      await Deno.writeTextFile(existingSource, "export const model = {};");

      catalog.upsert({
        source_path: existingSource,
        type_normalized: "valid-model",
        kind: "model",
        bundle_path: join(dir, "valid_model.js"),
        version: "1.0.0",
        description: "",
        extends_type: "",
        source_mtime: "",
        source_fingerprint: "fp-valid",
        state: "Indexed",
        extension_name: "@local/test",
        extension_version: "1.0.0",
        last_error: "",
      });

      catalog.upsert({
        source_path: deletedSource,
        type_normalized: "",
        kind: "model",
        bundle_path: "",
        version: "1.0.0",
        description: "",
        extends_type: "",
        source_mtime: "",
        source_fingerprint: "fp-deleted",
        state: "BundleBuildFailed",
        extension_name: "@local/test",
        extension_version: "1.0.0",
        last_error: "some build error",
      });

      await findStaleFiles({
        modelsDir: dir,
        catalog,
        discoverFiles: discoverExcludingTestFiles,
        kinds: ["model"],
      });

      const remaining = catalog.findByKind("model");
      const bbfEntry = remaining.find((r) => r.state === "BundleBuildFailed");
      assertEquals(
        bbfEntry !== undefined,
        true,
        "BundleBuildFailed entry for deleted source must be preserved by findStaleFiles (reconcile handles cleanup)",
      );

      const indexedEntry = remaining.find((r) => r.state === "Indexed");
      assertEquals(
        indexedEntry !== undefined,
        true,
        "Indexed entry for existing source must survive",
      );
    } finally {
      catalog.close();
    }
  } finally {
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
});

Deno.test("findStaleFiles: ValidationFailed entries for missing sources are removed from catalog", async () => {
  const dir = await Deno.makeTempDir({ prefix: "swamp_stale_vf_" });
  try {
    const dbPath = join(dir, "catalog.db");
    const catalog = new ExtensionCatalogStore(dbPath);
    try {
      const deletedSource = join(dir, "deleted_model.ts");

      catalog.upsert({
        source_path: deletedSource,
        type_normalized: "",
        kind: "model",
        bundle_path: "",
        version: "1.0.0",
        description: "",
        extends_type: "",
        source_mtime: "",
        source_fingerprint: "fp-deleted",
        state: "ValidationFailed",
        extension_name: "@local/test",
        extension_version: "1.0.0",
        last_error: "validation error",
      });

      await findStaleFiles({
        modelsDir: dir,
        catalog,
        discoverFiles: discoverExcludingTestFiles,
        kinds: ["model"],
      });

      const remaining = catalog.findByKind("model");
      assertEquals(
        remaining.length,
        0,
        "ValidationFailed entry for deleted source must be removed by findStaleFiles",
      );
    } finally {
      catalog.close();
    }
  } finally {
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
});

function makeStubAdapter(loaded: Set<string>): KindAdapter {
  return {
    kind: "model",
    bundleSubdir: "bundles",
    catalogKinds: ["model"],
    primaryExportKey: "model",
    exportRegex: /export\s+const\s+model\s*[=:]/,
    useResolver: false,
    validatePrimaryExport() {
      return { success: true, data: {} };
    },
    formatValidationError() {
      return "validation error";
    },
    normalizeType() {
      return "";
    },
    extractTypeFromSource() {
      return null;
    },
    register() {},
    registerLazy() {},
    promoteFromLazy(_type, _validated, _module, _ctx) {
      loaded.add(_type);
    },
    hasType(type) {
      return loaded.has(type);
    },
    isFullyLoaded(type) {
      return loaded.has(type);
    },
  };
}

/**
 * the deno path is fictional on purpose: a real Deno there would let bundling
 * succeed where tests need it to fail; passing-bundle tests take the
 * trustPulledCache fast path and never spawn one
 */
const stubDenoRuntime: DenoRuntime = {
  ensureDeno: () => Promise.resolve("/nonexistent/swamp-test/deno"),
  getDenoEnv: () => Deno.env.toObject(),
};

Deno.test("load: indexOnly bundles files without importing or registering types", async () => {
  const dir = await Deno.makeTempDir({ prefix: "swamp_1684_" });
  try {
    // Set up a pulled-extensions directory structure so bundleWithCache
    // takes the trustPulledCache fast path (no Deno subprocess).
    const pulledDir = join(dir, ".swamp", "pulled-extensions", "@test", "ext");
    const modelsDir = join(pulledDir, "models");
    await Deno.mkdir(modelsDir, { recursive: true });

    const sourcePath = join(modelsDir, "my_type.ts");
    await Deno.writeTextFile(
      sourcePath,
      'export const model = { type: "@test/my-type", name: "my-type" };\n',
    );

    // Pre-create the bundle at the expected path so bundleWithCache
    // returns it from cache without shelling out to Deno.
    const { bundleNamespace: bn } = await import(
      "../../infrastructure/persistence/paths.ts"
    );
    const ns = bn(modelsDir, dir);
    const bundleDir = join(dir, ".swamp", "bundles", ns);
    await Deno.mkdir(bundleDir, { recursive: true });
    const bundlePath = join(bundleDir, "my_type.js");
    await Deno.writeTextFile(
      bundlePath,
      'export const model = { type: "@test/my-type", name: "my-type" };\n',
    );

    const registered = new Set<string>();
    const adapter = makeStubAdapter(registered);

    const loader = new ExtensionLoader(
      stubDenoRuntime,
      adapter,
      dir,
      undefined,
      undefined,
    );

    const result = await loader.load(modelsDir, { indexOnly: true });

    assertEquals(
      result.loaded.length > 0,
      true,
      "indexOnly should report files as loaded (bundled)",
    );
    assertEquals(
      registered.size,
      0,
      "indexOnly must not register any types — they should stay lazy",
    );
    assertEquals(
      result.extended.length,
      0,
      "indexOnly must not process secondary exports",
    );
  } finally {
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
});

Deno.test("load: without indexOnly imports and registers types normally", async () => {
  const dir = await Deno.makeTempDir({ prefix: "swamp_1684_eager_" });
  try {
    const pulledDir = join(dir, ".swamp", "pulled-extensions", "@test", "ext");
    const modelsDir = join(pulledDir, "models");
    await Deno.mkdir(modelsDir, { recursive: true });

    const sourcePath = join(modelsDir, "eager_type.ts");
    await Deno.writeTextFile(
      sourcePath,
      'export const model = { type: "@test/eager", name: "eager" };\n',
    );

    const { bundleNamespace: bn } = await import(
      "../../infrastructure/persistence/paths.ts"
    );
    const ns = bn(modelsDir, dir);
    const bundleDir = join(dir, ".swamp", "bundles", ns);
    await Deno.mkdir(bundleDir, { recursive: true });
    const bundlePath = join(bundleDir, "eager_type.js");
    await Deno.writeTextFile(
      bundlePath,
      'export const model = { type: "@test/eager", name: "eager" };\n',
    );

    const registered = new Set<string>();
    const adapter: KindAdapter = {
      kind: "model",
      bundleSubdir: "bundles",
      catalogKinds: ["model"],
      primaryExportKey: "model",
      exportRegex: /export\s+const\s+model\s*[=:]/,
      useResolver: false,
      validatePrimaryExport() {
        return { success: true, data: { type: "@test/eager" } };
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
      promoteFromLazy() {},
      hasType(type) {
        return registered.has(type);
      },
      isFullyLoaded(type) {
        return registered.has(type);
      },
    };

    const loader = new ExtensionLoader(
      stubDenoRuntime,
      adapter,
      dir,
      undefined,
      undefined,
    );

    const result = await loader.load(modelsDir, {
      skipAlreadyRegistered: true,
    });

    assertEquals(
      result.loaded.length > 0,
      true,
      "eager load should report files as loaded",
    );
    assertEquals(
      registered.has("@test/eager"),
      true,
      "eager load must register the type",
    );
  } finally {
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
});

async function writePulledModel(
  repoDir: string,
  modelsDir: string,
  fileBase: string,
  type: string,
  bundlePrefix = "",
): Promise<string> {
  const sourcePath = join(modelsDir, `${fileBase}.ts`);
  await Deno.writeTextFile(
    sourcePath,
    `export const model = { type: "${type}", name: "${fileBase}" };\n`,
  );
  const bundleDir = join(
    repoDir,
    ".swamp",
    "bundles",
    bundleNamespace(modelsDir, repoDir),
  );
  await Deno.mkdir(bundleDir, { recursive: true });
  await Deno.writeTextFile(
    join(bundleDir, `${fileBase}.js`),
    `${bundlePrefix}export const model = { type: "${type}", name: "${fileBase}" };\n`,
  );
  return sourcePath;
}

function makeRegisteringAdapter(registered: Set<string>): KindAdapter {
  return {
    ...makeStubAdapter(registered),
    validatePrimaryExport(exported: unknown) {
      return {
        success: true,
        data: { type: (exported as { type: string }).type },
      };
    },
    normalizeType(validated: Record<string, unknown>) {
      return String(validated.type ?? "");
    },
    register(type: string) {
      registered.add(type);
    },
  };
}

// A bundle that throws when imported: a skipped source must never reach
// import, so any import of it shows up as a load failure.
const THROWING_BUNDLE_PREFIX =
  'throw new Error("skipped source was imported");\n';

Deno.test("load: skipSourcePaths skips a listed source before it is imported", async () => {
  const dir = await Deno.makeTempDir({ prefix: "swamp_2355_skip_" });
  try {
    const modelsDir = join(
      dir,
      ".swamp",
      "pulled-extensions",
      "@test",
      "ext",
      "models",
    );
    await Deno.mkdir(modelsDir, { recursive: true });
    const skippedType = `@test/skipped-${crypto.randomUUID()}`;
    const freshType = `@test/fresh-${crypto.randomUUID()}`;
    const skippedPath = await writePulledModel(
      dir,
      modelsDir,
      "skipped",
      skippedType,
      THROWING_BUNDLE_PREFIX,
    );
    await writePulledModel(dir, modelsDir, "fresh", freshType);

    const registered = new Set<string>();
    const loader = new ExtensionLoader(
      stubDenoRuntime,
      makeRegisteringAdapter(registered),
      dir,
    );
    const result = await loader.load(modelsDir, {
      skipAlreadyRegistered: true,
      skipSourcePaths: new Set([canonicalizePath(skippedPath)]),
    });

    assertEquals(
      result.failed,
      [],
      "the skipped source's bundle must not be imported",
    );
    assertEquals(result.loaded, ["fresh.ts"]);
    assertEquals(registered.has(skippedType), false);
    assertEquals(
      registered.has(freshType),
      true,
      "a source not in skipSourcePaths still loads and registers",
    );
  } finally {
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
});

Deno.test("load: indexOnly honours skipSourcePaths", async () => {
  const dir = await Deno.makeTempDir({ prefix: "swamp_2355_skip_index_" });
  try {
    const modelsDir = join(
      dir,
      ".swamp",
      "pulled-extensions",
      "@test",
      "ext",
      "models",
    );
    await Deno.mkdir(modelsDir, { recursive: true });
    const skippedPath = await writePulledModel(
      dir,
      modelsDir,
      "skipped",
      `@test/skipped-${crypto.randomUUID()}`,
    );
    await writePulledModel(
      dir,
      modelsDir,
      "fresh",
      `@test/fresh-${crypto.randomUUID()}`,
    );

    const loader = new ExtensionLoader(
      stubDenoRuntime,
      makeRegisteringAdapter(new Set()),
      dir,
    );
    const result = await loader.load(modelsDir, {
      indexOnly: true,
      skipSourcePaths: new Set([canonicalizePath(skippedPath)]),
    });

    assertEquals(result.loaded, ["fresh.ts"]);
    assertEquals(result.failed, []);
  } finally {
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
});

Deno.test("load: indexOnly records bundling failures", async () => {
  const dir = await Deno.makeTempDir({ prefix: "swamp_1684_fail_" });
  try {
    const modelsDir = join(dir, "models");
    await Deno.mkdir(modelsDir, { recursive: true });

    // Source file that matches exportRegex but has no pre-existing bundle
    // and no real Deno to bundle it — bundleWithCache will fail.
    const sourcePath = join(modelsDir, "broken.ts");
    await Deno.writeTextFile(
      sourcePath,
      'export const model = { type: "@test/broken" };\n',
    );

    const registered = new Set<string>();
    const adapter = makeStubAdapter(registered);

    const loader = new ExtensionLoader(
      stubDenoRuntime,
      adapter,
      dir,
      undefined,
      undefined,
    );

    const result = await loader.load(modelsDir, { indexOnly: true });

    assertEquals(
      result.failed.length > 0,
      true,
      "bundling failure should be recorded",
    );
    assertEquals(
      registered.size,
      0,
      "failed bundles must not register types",
    );
  } finally {
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
});

Deno.test("loadSingleType: skips bundle without primary export and removes catalog entry", async () => {
  const dir = await Deno.makeTempDir({ prefix: "swamp_1018_" });
  try {
    const bundlePath = join(dir, "helper.js");
    await Deno.writeTextFile(
      bundlePath,
      "export const helper = true;\n",
    );

    const sourcePath = join(dir, "helper.ts");
    await Deno.writeTextFile(sourcePath, "");

    const dbPath = join(dir, "catalog.db");
    const catalog = new ExtensionCatalogStore(dbPath);
    try {
      catalog.upsert({
        type_normalized: "@test/broken",
        kind: "model",
        bundle_path: bundlePath,
        source_path: sourcePath,
        version: "1.0.0",
        description: "",
        extends_type: "",
        source_mtime: "",
        source_fingerprint: "",
      });

      assertEquals(
        catalog.findByType("@test/broken", "model") !== undefined,
        true,
        "catalog entry must exist before loadSingleType",
      );

      const loaded = new Set<string>();
      const adapter = makeStubAdapter(loaded);
      const lockfileRepo = new LockfileRepository(join(dir, "lockfile.json"));
      const repository = new ExtensionRepository({
        catalog,
        lockfileRepository: lockfileRepo,
        repoRoot: dir,
      });
      const loader = new ExtensionLoader(
        stubDenoRuntime,
        adapter,
        dir,
        undefined,
        repository,
      );

      await loader.loadSingleType("@test/broken", {
        bundlePath,
        sourcePath,
      });

      assertEquals(
        loaded.has("@test/broken"),
        false,
        "broken bundle must not be promoted",
      );
      assertEquals(
        catalog.findByType("@test/broken", "model"),
        undefined,
        "stale catalog entry must be removed after skip",
      );
    } finally {
      catalog.close();
    }
  } finally {
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
});

Deno.test("loadSingleType: an extension that fails to import is skipped; the base type and later extensions still load (swamp-club#2557)", async () => {
  const dir = await Deno.makeTempDir({ prefix: "swamp_2557_isolate_" });
  try {
    const bundlePath = join(dir, "base.js");
    await Deno.writeTextFile(
      bundlePath,
      'export const model = { type: "@test/base" };\n',
    );
    const sourcePath = join(dir, "base.ts");
    await Deno.writeTextFile(sourcePath, "");

    const extRow = (name: string): ExtensionTypeRow => ({
      source_path: join(dir, `${name}.ts`),
      type_normalized: "@test/base",
      kind: "extension",
      bundle_path: join(dir, `${name}.js`),
      version: "",
      description: "",
      extends_type: "@test/base",
      source_mtime: "",
      source_fingerprint: "",
    });

    const loaded = new Set<string>();
    const attached: string[] = [];
    const adapter: KindAdapter = {
      ...makeStubAdapter(loaded),
      findExtensionsForType: () => [extRow("broken"), extRow("good")],
      importAndExtendBundle: (entry) => {
        if (entry.source_path.endsWith("broken.ts")) {
          return Promise.reject(new Error("bundle import failed"));
        }
        attached.push(entry.source_path);
        return Promise.resolve();
      },
    };

    const catalog = new ExtensionCatalogStore(join(dir, "catalog.db"));
    try {
      const repository = new ExtensionRepository({
        catalog,
        lockfileRepository: new LockfileRepository(join(dir, "lockfile.json")),
        repoRoot: dir,
      });
      const loader = new ExtensionLoader(
        stubDenoRuntime,
        adapter,
        dir,
        undefined,
        repository,
      );

      await loader.loadSingleType("@test/base", { bundlePath, sourcePath });

      assertEquals(loaded.has("@test/base"), true, "base type must load");
      assertEquals(attached, [join(dir, "good.ts")]);
    } finally {
      catalog.close();
    }
  } finally {
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
});

Deno.test("loadSingleType then attachPendingExtensionsForType: an extension is imported once and never collides with itself (swamp-club#2562)", async () => {
  const type = `@test/self-${crypto.randomUUID().slice(0, 8)}`;
  const dir = await Deno.makeTempDir({ prefix: "swamp_2562_self_" });
  const baseBundle = join(dir, "base.js");
  const extBundle = join(dir, "ext.js");
  await Deno.writeTextFile(
    baseBundle,
    `const { z } = globalThis.__swamp_zod;
export const model = {
  type: "${type}",
  version: "2026.01.01.1",
  methods: {
    get: { description: "get", arguments: z.object({}), execute: async () => ({}) },
  },
};
`,
  );
  await Deno.writeTextFile(
    extBundle,
    `const { z } = globalThis.__swamp_zod;
export const extension = {
  type: "${type}",
  methods: [{
    probe: { description: "probe", arguments: z.object({}), execute: async () => ({}) },
  }],
};
`,
  );
  await Deno.writeTextFile(join(dir, "base.ts"), "");
  await Deno.writeTextFile(join(dir, "ext.ts"), "");
  const catalog = new ExtensionCatalogStore(join(dir, "catalog.db"));
  const originalImport = modelKindAdapter.importAndExtendBundle!;
  let imports = 0;
  modelKindAdapter.importAndExtendBundle = (...args) => {
    imports++;
    return originalImport(...args);
  };
  resetExtensionLoadWarnings();
  clearAttachedExtensions();
  try {
    catalog.upsert({
      source_path: join(dir, "base.ts"),
      type_normalized: type,
      kind: "model",
      bundle_path: baseBundle,
      version: "2026.01.01.1",
      description: "",
      extends_type: "",
      source_mtime: "",
      source_fingerprint: "fp-base",
    });
    catalog.upsert({
      source_path: join(dir, "ext.ts"),
      type_normalized: type,
      kind: "extension",
      bundle_path: extBundle,
      version: "",
      description: "",
      extends_type: type,
      source_mtime: "",
      source_fingerprint: "fp-ext",
    });
    const repository = new ExtensionRepository({
      catalog,
      lockfileRepository: new LockfileRepository(join(dir, "lockfile.json")),
      repoRoot: dir,
    });
    const loader = new ExtensionLoader(
      stubDenoRuntime,
      modelKindAdapter,
      dir,
      undefined,
      repository,
    );

    await loader.loadSingleType(type, {
      bundlePath: baseBundle,
      sourcePath: join(dir, "base.ts"),
    });
    await loader.attachPendingExtensionsForType(type);

    assertEquals(imports, 1);
    assertEquals(
      "probe" in (modelRegistry.get(type)?.methods ?? {}),
      true,
    );
    assertEquals(
      getExtensionLoadWarnings().filter((w) => w.error.includes("probe")),
      [],
    );
  } finally {
    modelKindAdapter.importAndExtendBundle = originalImport;
    catalog.close();
    clearAttachedExtensions();
    resetExtensionLoadWarnings();
    modelRegistry.invalidateType(type);
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
});

Deno.test("importBundle: file URL import error propagates instead of falling to data URL", async () => {
  // A bundle that throws ERR_INVALID_ARG_VALUE when imported via data: URL
  // because createRequire rejects non-file URLs. The file URL import should
  // succeed, so this test verifies the data: URL fallback is NOT reached
  // when the bundle file exists on disk.
  const dir = await Deno.makeTempDir({ prefix: "swamp_import_propagate_" });
  try {
    const bundlePath = join(dir, "throwing_bundle.js");
    const throwingJs = `import { createRequire } from "node:module";\n` +
      `const require = createRequire(import.meta.url);\n` +
      `export const model = { type: "@test/propagate" };\n`;
    await Deno.writeTextFile(bundlePath, throwingJs);

    const baseUrl = toFileUrl(bundlePath).href;
    const mod = await import(`${baseUrl}?fp=test`);
    assertEquals(mod.model.type, "@test/propagate");

    const encoded = btoa(throwingJs);
    await assertRejects(
      () => import(`data:application/javascript;base64,${encoded}`),
      TypeError,
      "must be a file URL",
    );
  } finally {
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
});

async function loadHelperOnlyDir(
  indexOnly: boolean,
): Promise<{ records: LogRecord[]; loaded: string[]; failed: string[] }> {
  const dir = await Deno.makeTempDir({ prefix: "swamp_2318_" });
  const records: LogRecord[] = [];
  try {
    const modelsDir = join(dir, "models");
    await Deno.mkdir(join(modelsDir, "demo", "lib"), { recursive: true });
    await Deno.writeTextFile(
      join(modelsDir, "demo", "lib", "helper.ts"),
      "export function greet(n: string): string { return n; }\n",
    );

    await configure({
      sinks: { capture: (record: LogRecord) => records.push(record) },
      loggers: [
        {
          category: ["swamp", "model", "loader"],
          lowestLevel: "debug",
          sinks: ["capture"],
        },
        { category: ["logtape", "meta"], lowestLevel: "warning", sinks: [] },
      ],
      reset: true,
    });

    const loader = new ExtensionLoader(
      stubDenoRuntime,
      makeStubAdapter(new Set<string>()),
      dir,
    );
    const result = await loader.load(modelsDir, { indexOnly });
    return {
      records,
      loaded: result.loaded,
      failed: result.failed.map((f) => f.file),
    };
  } finally {
    await reset();
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
}

for (const indexOnly of [true, false]) {
  Deno.test(`load: file without model export is logged at debug as a helper module (indexOnly=${indexOnly})`, async () => {
    const { records, loaded, failed } = await loadHelperOnlyDir(indexOnly);

    assertEquals(loaded, [], "helper modules must not be loaded");
    assertEquals(failed, [], "helper modules must not be reported as failed");

    const helperFile = join("demo", "lib", "helper.ts");
    const helperRecords = records.filter((r) =>
      r.message.some((part) => part === helperFile)
    );
    assertEquals(
      helperRecords.map((r) => r.level),
      ["debug"],
      "helper module must be logged exactly once, at debug",
    );
    const text = helperRecords[0].message.map(String).join("");
    assertStringIncludes(text, "as a helper module");
    assertStringIncludes(text, "not a model entry point");
  });
}

async function loadWithExistingBundle(args: {
  pulled: boolean;
  indexOnly: boolean;
}): Promise<{ records: LogRecord[]; failed: string[]; bundleCalls: number }> {
  const dir = await Deno.makeTempDir({ prefix: "swamp_2354_" });
  const records: LogRecord[] = [];
  try {
    const modelsDir = args.pulled
      ? join(dir, ".swamp", "pulled-extensions", "@test", "ext", "models")
      : join(dir, "extensions", "models");
    await Deno.mkdir(modelsDir, { recursive: true });
    const source =
      'export const model = { type: "@test/cached", name: "cached" };\n';
    await Deno.writeTextFile(join(modelsDir, "cached.ts"), source);

    const { bundleNamespace: bn } = await import(
      "../../infrastructure/persistence/paths.ts"
    );
    const bundleDir = join(dir, ".swamp", "bundles", bn(modelsDir, dir));
    await Deno.mkdir(bundleDir, { recursive: true });
    await Deno.writeTextFile(join(bundleDir, "cached.js"), source);

    await configure({
      sinks: { capture: (record: LogRecord) => records.push(record) },
      loggers: [
        {
          category: ["swamp", "model", "loader"],
          lowestLevel: "debug",
          sinks: ["capture"],
        },
        { category: ["logtape", "meta"], lowestLevel: "warning", sinks: [] },
      ],
      reset: true,
    });

    const loader = new ExtensionLoader(
      stubDenoRuntime,
      makeStubAdapter(new Set<string>()),
      dir,
    );
    const { result, calls } = await withMockedCommand(
      () => ({ stdout: "", stderr: "simulated bundle failure", code: 1 }),
      () => loader.load(modelsDir, { indexOnly: args.indexOnly }),
    );
    return {
      records,
      failed: result.failed.map((f) => f.file),
      bundleCalls: calls.length,
    };
  } finally {
    await reset();
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
}

function warningTexts(records: LogRecord[]): string[] {
  return records
    .filter((r) => r.level === "warning")
    .map((r) => r.message.map(String).join(""));
}

for (const indexOnly of [true, false]) {
  Deno.test(`load: pulled extension with an existing bundle logs no warning (indexOnly=${indexOnly})`, async () => {
    const { records, failed, bundleCalls } = await loadWithExistingBundle({
      pulled: true,
      indexOnly,
    });

    assertEquals(failed, [], "trusted pulled bundle must load");
    assertEquals(bundleCalls, 0, "no rebundle is attempted");
    assertEquals(
      warningTexts(records),
      [],
      "reusing a pulled extension's bundle is not a failure",
    );
    const trusted = records.filter((r) =>
      r.message.map(String).join("").includes(
        "Using existing bundle for pulled extension",
      )
    );
    assertEquals(trusted.map((r) => r.level), ["debug"]);
  });

  Deno.test(`load: failed rebundle with an existing bundle warns once with the error (indexOnly=${indexOnly})`, async () => {
    const { records, failed, bundleCalls } = await loadWithExistingBundle({
      pulled: false,
      indexOnly,
    });

    assertEquals(failed, [], "cached bundle must be used after the failure");
    assertEquals(bundleCalls, 1, "one rebundle is attempted");
    const warnings = warningTexts(records);
    assertEquals(warnings.length, 1, "exactly one warning per failed rebundle");
    assertStringIncludes(warnings[0], "Rebundle failed for");
    assertStringIncludes(warnings[0], "simulated bundle failure");
  });
}

Deno.test("buildIndex: a layout-version eviction keeps install staging (swamp-club#2723)", async () => {
  const dir = await Deno.makeTempDir({ prefix: "swamp_2723_evict_" });
  try {
    const modelsDir = join(dir, "extensions", "models");
    await Deno.mkdir(modelsDir, { recursive: true });
    const bundleKindDir = join(dir, ".swamp", "bundles");
    const staleBundle = join(bundleKindDir, "abcd1234", "stale.js");
    const staged = join(
      bundleKindDir,
      `.swamp-staging-${crypto.randomUUID()}`,
      "new",
      "1",
      "fresh.js",
    );
    for (const path of [staleBundle, staged]) {
      await Deno.mkdir(join(path, ".."), { recursive: true });
      await Deno.writeTextFile(path, "// bundle");
    }

    const catalog = new ExtensionCatalogStore(join(dir, "catalog.db"));
    try {
      catalog.markPopulated("model");
      catalog.setLayoutVersion("an-older-layout");
      const repository = new ExtensionRepository({
        catalog,
        lockfileRepository: new LockfileRepository(join(dir, "lockfile.json")),
        repoRoot: dir,
      });
      const loader = new ExtensionLoader(
        stubDenoRuntime,
        makeStubAdapter(new Set()),
        dir,
        undefined,
        repository,
      );
      await loader.buildIndex(modelsDir);

      let staleLeft = true;
      try {
        await Deno.stat(staleBundle);
      } catch {
        staleLeft = false;
      }
      assertEquals(staleLeft, false, "stale bundles are evicted");
      assertEquals(await Deno.readTextFile(staged), "// bundle");
    } finally {
      catalog.close();
    }
  } finally {
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
});

/**
 * Indexes one pulled source through `bundleAndIndexOne` with a prober that
 * answers `result`. The bundle marks the global of any isolate that
 * imports it, so the returned `imported` is true only if the loader
 * imported it in-process.
 */
async function indexWithProbeResult(
  result: BundleProbeResult,
  options: {
    trustPulledCache?: boolean;
    checkBundle?: (js: string, bundlePath: string) => void | Promise<void>;
  } = {},
): Promise<{
  index: () => ReturnType<ExtensionLoader["bundleAndIndexOne"]>;
  requests: BundleProbeRequest[];
  imported: () => boolean;
  cleanup: () => Promise<void>;
}> {
  const dir = await Deno.makeTempDir({ prefix: "swamp_3374_" });
  const marker = `__swamp_3374_unit_${crypto.randomUUID()}`;
  const modelsDir = join(
    dir,
    ".swamp",
    "pulled-extensions",
    "@test",
    "ext",
    "models",
  );
  await Deno.mkdir(modelsDir, { recursive: true });
  const body = `globalThis[${JSON.stringify(marker)}] = true;\n` +
    'export const model = { type: "@test/probed" };\n';
  const sourcePath = join(modelsDir, "probed.ts");
  await Deno.writeTextFile(sourcePath, body);
  const bundleDir = join(
    dir,
    ".swamp",
    "bundles",
    bundleNamespace(modelsDir, dir),
  );
  await Deno.mkdir(bundleDir, { recursive: true });
  await Deno.writeTextFile(join(bundleDir, "probed.js"), body);

  const requests: BundleProbeRequest[] = [];
  const prober: BundleProber = {
    probe(request) {
      requests.push(request);
      return Promise.resolve(result);
    },
    release: () => Promise.resolve(),
  };
  const loader = new ExtensionLoader(
    stubDenoRuntime,
    makeStubAdapter(new Set()),
    dir,
    undefined,
    undefined,
    prober,
  );
  return {
    index: () =>
      loader.bundleAndIndexOne({
        absolutePath: sourcePath,
        relativePath: "probed.ts",
        baseDir: modelsDir,
        trustPulledCache: options.trustPulledCache ?? true,
        checkBundle: options.checkBundle,
      }),
    requests,
    imported: () => (globalThis as Record<string, unknown>)[marker] === true,
    cleanup: () => Deno.remove(dir, { recursive: true }).catch(() => {}),
  };
}

Deno.test("bundleAndIndexOne: with a prober, indexes from the probe result without importing the bundle", async () => {
  const probed = await indexWithProbeResult({
    tag: "primary",
    typeNormalized: "@test/probed",
    version: "1",
    description: "d",
  });
  try {
    const out = await probed.index();
    assertEquals(out?.typeNormalized, "@test/probed");
    assertEquals(out?.kind, "model");
    assertEquals(probed.requests.length, 1);
    assertEquals(probed.requests[0].kind, "model");
    assertStringIncludes(probed.requests[0].importUrl, "probed.js?");
    assertEquals(probed.imported(), false);
  } finally {
    await probed.cleanup();
  }
});

Deno.test("bundleAndIndexOne: a probe that finds no export indexes nothing", async () => {
  const probed = await indexWithProbeResult({ tag: "no-export" });
  try {
    assertEquals(await probed.index(), null);
    assertEquals(probed.imported(), false);
  } finally {
    await probed.cleanup();
  }
});

Deno.test("bundleAndIndexOne: a probe validation failure is a ValidationError", async () => {
  const probed = await indexWithProbeResult({
    tag: "validation-failed",
    message: "name is required",
  });
  try {
    const error = await assertRejects(
      probed.index,
      ValidationError,
      "name is required",
    );
    assertEquals(error instanceof ProbeFailedError, false);
  } finally {
    await probed.cleanup();
  }
});

Deno.test("bundleAndIndexOne: an import that throws in the probe stays a retryable plain error", async () => {
  const probed = await indexWithProbeResult({
    tag: "import-failed",
    message: "boom at import",
  });
  try {
    const error = await assertRejects(probed.index, Error, "boom at import");
    assertEquals(error instanceof ValidationError, false);
  } finally {
    await probed.cleanup();
  }
});

for (
  const result of [
    { tag: "timed-out", timeoutMs: 10 },
    { tag: "exited", code: 3 },
  ] as const
) {
  Deno.test(`bundleAndIndexOne: a probe that ${result.tag} is a ProbeFailedError`, async () => {
    const probed = await indexWithProbeResult(result);
    try {
      const error = await assertRejects(probed.index, ProbeFailedError);
      // The fixture is a pulled source, which is not the user's to edit.
      assertStringIncludes(error.message, "probed.ts was not indexed");
      assertStringIncludes(error.message, "Upgrade or re-pull the extension");
      assertEquals(probed.imported(), false);
    } finally {
      await probed.cleanup();
    }
  });
}

for (
  const [label, trustPulledCache] of [
    ["a trusted pulled bundle", true],
    ["the bundle on disk after a failed rebuild", false],
  ] as const
) {
  Deno.test(`bundleAndIndexOne: checkBundle is not given ${label}`, async () => {
    const checked: string[] = [];
    const probed = await indexWithProbeResult({
      tag: "primary",
      typeNormalized: "@test/probed",
      version: "1",
      description: "d",
    }, {
      trustPulledCache,
      checkBundle: (_js, bundlePath) => {
        checked.push(bundlePath);
      },
    });
    try {
      assertEquals((await probed.index())?.typeNormalized, "@test/probed");
      // Only a bundle built here is new; the one on disk came with the
      // archive, which pull scans before installing it.
      assertEquals(checked, []);
      assertEquals(probed.requests.length, 1);
    } finally {
      await probed.cleanup();
    }
  });
}

const shadowingModelCode = (description: string) =>
  `const { z } = globalThis.__swamp_zod;
export const model = {
  type: "command/shell",
  version: "2026.09.26.1",
  globalArguments: z.object({}),
  resources: {
    data: {
      description: "x",
      schema: z.object({}),
      lifetime: "infinite",
      garbageCollection: 1,
    },
  },
  methods: {
    noop: {
      description: "${description}",
      arguments: z.object({}),
      execute: async () => ({ dataHandles: [] }),
    },
  },
};
`;

Deno.test("buildIndex: a changed pulled source typed command/shell leaves the built-in and its fingerprint alone (swamp-club#2746)", async () => {
  await import("../models/command/shell/shell_model.ts");
  const builtIn = modelRegistry.get("command/shell")!;
  const builtInFingerprint = builtIn.sourceFingerprint;
  const dir = await Deno.makeTempDir({ prefix: "swamp_2746_fp_" });
  const extName = `@test/shadow-${crypto.randomUUID().slice(0, 8)}`;
  const modelsDir = join(dir, ".swamp", "pulled-extensions", extName, "models");
  const sourcePath = join(modelsDir, "shell.ts");
  const lockfilePath = join(
    dir,
    "extensions",
    "models",
    "upstream_extensions.json",
  );
  await Deno.mkdir(modelsDir, { recursive: true });
  await Deno.mkdir(join(lockfilePath, ".."), { recursive: true });
  await Deno.writeTextFile(
    lockfilePath,
    JSON.stringify({ [extName]: { version: "1.0.0", files: [] } }),
  );
  await Deno.writeTextFile(sourcePath, shadowingModelCode("first"));
  const catalog = new ExtensionCatalogStore(join(dir, ".swamp", "catalog.db"));
  const copyingBundler = async (_cmd: string, args: string[]) => {
    const out = args[args.indexOf("-o") + 1];
    await Deno.writeTextFile(
      out,
      await Deno.readTextFile(args[args.length - 1]),
    );
    return { stdout: "", stderr: "", code: 0 };
  };
  try {
    const loader = new ExtensionLoader(
      stubDenoRuntime,
      modelKindAdapter,
      dir,
      undefined,
      new ExtensionRepository({
        catalog,
        lockfileRepository: await LockfileRepository.create(lockfilePath),
        repoRoot: dir,
      }),
    );
    await withMockedCommand(copyingBundler, () => loader.buildIndex(modelsDir));
    await Deno.writeTextFile(sourcePath, shadowingModelCode("second"));
    const later = new Date(Date.now() + 60_000);
    await Deno.utime(sourcePath, later, later);
    await withMockedCommand(copyingBundler, () => loader.buildIndex(modelsDir));

    assertEquals(modelRegistry.get("command/shell") === builtIn, true);
    assertEquals(builtIn.sourceFingerprint, builtInFingerprint);
  } finally {
    if (modelRegistry.get("command/shell") !== builtIn) {
      modelRegistry.invalidateType("command/shell");
      modelRegistry.register(builtIn);
    }
    builtIn.sourceFingerprint = builtInFingerprint;
    catalog.close();
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
});

class RecordThrowingCatalogStore extends ExtensionCatalogStore {
  armed = false;
  override recordSourceModules(
    sourcePath: string,
    modules: readonly string[],
    options?: { graphPending?: boolean },
  ): void {
    if (this.armed) throw new Error("simulated catalog write failure");
    super.recordSourceModules(sourcePath, modules, options);
  }
}

async function recordedAfterOneBundle(args: {
  pulled?: boolean;
  bundleFails?: boolean;
  cachedBundle?: boolean;
  reader?: (paths: { entry: string; lib: string; side: string }) =>
    | SourceModuleGraph
    | Error;
  seed?: (paths: { entry: string; lib: string }) => string[];
  seedGraphPending?: boolean;
  viaBuildIndex?: boolean;
  recordThrows?: boolean;
}): Promise<{
  recorded: readonly string[] | undefined;
  graphPending: boolean;
  readerCalls: number;
  failed: number;
  paths: { entry: string; lib: string; side: string; missing: string };
}> {
  const dir = await Deno.makeTempDir({ prefix: "swamp_3385_record_" });
  const catalog = args.recordThrows
    ? new RecordThrowingCatalogStore(join(dir, "catalog.db"))
    : new ExtensionCatalogStore(join(dir, "catalog.db"));
  try {
    const extDir = args.pulled
      ? join(dir, ".swamp", "pulled-extensions", "@test", "ext")
      : join(dir, "extensions");
    const modelsDir = join(extDir, "models");
    await Deno.mkdir(modelsDir, { recursive: true });
    await Deno.mkdir(join(extDir, "lib"), { recursive: true });
    const paths = {
      entry: join(modelsDir, "rec.ts"),
      lib: join(extDir, "lib", "msg.ts"),
      side: join(modelsDir, "side.ts"),
      missing: join(extDir, "lib", "gone.ts"),
    };
    await Deno.writeTextFile(
      paths.entry,
      'import { MSG } from "../lib/msg.ts";\nimport "./side.ts";\n' +
        'export const model = { type: "@test/rec", name: MSG };\n',
    );
    await Deno.writeTextFile(paths.lib, 'export const MSG = "v1";\n');
    await Deno.writeTextFile(paths.side, "globalThis.x = 1;\n");
    if (args.cachedBundle || args.pulled) {
      const bundleDir = join(
        dir,
        ".swamp",
        "bundles",
        bundleNamespace(modelsDir, dir),
      );
      await Deno.mkdir(bundleDir, { recursive: true });
      await Deno.writeTextFile(join(bundleDir, "rec.js"), "export {};\n");
    }
    let warming = false;
    let readerCalls = 0;
    const reader: ModuleGraphReaderFactory = () => ({
      read: () => {
        if (warming) {
          return Promise.reject(new Error("no module graph while warming"));
        }
        readerCalls++;
        const graph = args.reader?.(paths) ??
          new Error("no module graph in this test");
        return graph instanceof Error
          ? Promise.reject(graph)
          : Promise.resolve(graph);
      },
    });
    const loader = new ExtensionLoader(
      stubDenoRuntime,
      makeStubAdapter(new Set<string>()),
      dir,
      undefined,
      new ExtensionRepository({
        catalog,
        lockfileRepository: new LockfileRepository(join(dir, "lockfile.json")),
        repoRoot: dir,
      }),
      undefined,
      reader,
    );
    // A first pass populates the catalog, so buildIndex takes the warm
    // scan, which rebundles the stale sources, not the cold full load.
    if (args.viaBuildIndex) {
      warming = true;
      await withMockedCommand((_command, commandArgs) => {
        const out = commandArgs[commandArgs.indexOf("-o") + 1];
        Deno.writeTextFileSync(out, "export {};\n");
        return { stdout: "", stderr: "", code: 0 };
      }, () => loader.buildIndex(modelsDir));
      warming = false;
    }
    const seeded = args.seed?.(paths);
    if (seeded) {
      catalog.recordSourceModules(paths.entry, seeded, {
        graphPending: args.seedGraphPending,
      });
    }
    if (catalog instanceof RecordThrowingCatalogStore) catalog.armed = true;
    const { result } = await withMockedCommand(
      (_command, commandArgs) => {
        if (args.bundleFails) {
          return { stdout: "", stderr: "simulated bundle failure", code: 1 };
        }
        const out = commandArgs[commandArgs.indexOf("-o") + 1];
        Deno.writeTextFileSync(out, "export {};\n");
        return { stdout: "", stderr: "", code: 0 };
      },
      () =>
        args.viaBuildIndex
          ? loader.buildIndex(modelsDir)
          : loader.load(modelsDir, { indexOnly: true }),
    );
    return {
      recorded: catalog.findSourceModules(paths.entry),
      graphPending: catalog.isSourceGraphPending(paths.entry),
      readerCalls,
      failed: result.failed.length,
      paths,
    };
  } finally {
    catalog.close();
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
}

Deno.test("bundleWithCache: a fresh bundle records its module graph, missing modules included (swamp-club#3385)", async () => {
  const { recorded, readerCalls, paths } = await recordedAfterOneBundle({
    reader: (p) => ({
      modules: [
        { path: p.entry, kind: "code" },
        { path: p.lib, kind: "code" },
        { path: p.side, kind: "code" },
      ],
      edges: [],
      missing: [{ path: join(p.lib, "..", "gone.ts"), reason: "not found" }],
    }),
  });
  assertEquals(readerCalls, 1);
  assertEquals(recorded, [paths.entry, paths.lib, paths.side, paths.missing]);
});

Deno.test("bundleWithCache: an unreadable module graph records the relative imports in the kind directory (swamp-club#3385)", async () => {
  const { recorded, readerCalls, paths } = await recordedAfterOneBundle({});
  assertEquals(readerCalls, 1);
  assertEquals(recorded, [paths.entry]);
});

Deno.test("bundleWithCache: a failed rebundle records the relative imports, so the warm scan does not retry it on every command (swamp-club#3385)", async () => {
  const { recorded, readerCalls, paths } = await recordedAfterOneBundle({
    bundleFails: true,
    cachedBundle: true,
  });
  assertEquals(readerCalls, 0);
  assertEquals(recorded, [paths.entry]);
});

Deno.test("bundleWithCache: a failed rebundle keeps the module graph recorded earlier (swamp-club#3385)", async () => {
  const { recorded } = await recordedAfterOneBundle({
    bundleFails: true,
    cachedBundle: true,
    seed: (p) => [p.entry, p.lib],
  });
  assertEquals(recorded?.length, 2);
});

Deno.test("bundleWithCache: a fresh bundle replaces the relative imports recorded after a failure (swamp-club#3385)", async () => {
  const { recorded, paths } = await recordedAfterOneBundle({
    seed: (p) => [p.entry],
    reader: (p) => ({
      modules: [
        { path: p.entry, kind: "code" },
        { path: p.lib, kind: "code" },
      ],
      edges: [],
      missing: [],
    }),
  });
  assertEquals(recorded, [paths.entry, paths.lib]);
});

Deno.test("bundleWithCache: an unreadable module graph is recorded graph pending, for one retry (swamp-club#3487)", async () => {
  const { recorded, graphPending, paths } = await recordedAfterOneBundle({});
  assertEquals(recorded, [paths.entry]);
  assertEquals(graphPending, true);
});

Deno.test("buildIndex: a graph-pending source whose graph reads on retry records the graph (swamp-club#3487)", async () => {
  const { recorded, graphPending, readerCalls, paths } =
    await recordedAfterOneBundle({
      viaBuildIndex: true,
      seed: (p) => [p.entry],
      seedGraphPending: true,
      reader: (p) => ({
        modules: [
          { path: p.entry, kind: "code" },
          { path: p.lib, kind: "code" },
        ],
        edges: [],
        missing: [],
      }),
    });
  assertEquals(readerCalls, 1);
  assertEquals(recorded, [paths.entry, paths.lib]);
  assertEquals(graphPending, false);
});

Deno.test("buildIndex: a graph-pending source whose graph fails again keeps the relative imports for good (swamp-club#3487)", async () => {
  const { recorded, graphPending, readerCalls, paths } =
    await recordedAfterOneBundle({
      viaBuildIndex: true,
      seed: (p) => [p.entry],
      seedGraphPending: true,
    });
  assertEquals(readerCalls, 1);
  assertEquals(recorded, [paths.entry]);
  assertEquals(graphPending, false);
});

Deno.test("buildIndex: a graph-pending source whose retry bundle fails uses up its retry (swamp-club#3487)", async () => {
  const { recorded, graphPending, readerCalls, paths } =
    await recordedAfterOneBundle({
      viaBuildIndex: true,
      bundleFails: true,
      cachedBundle: true,
      seed: (p) => [p.entry],
      seedGraphPending: true,
    });
  assertEquals(readerCalls, 0);
  assertEquals(recorded, [paths.entry]);
  assertEquals(graphPending, false);
});

Deno.test("buildIndex: a source that has not been retried is recorded graph pending when its graph fails (swamp-club#3487)", async () => {
  const { graphPending, readerCalls } = await recordedAfterOneBundle({
    viaBuildIndex: true,
    seed: (p) => [p.entry],
  });
  assertEquals(readerCalls, 1);
  assertEquals(graphPending, true);
});

Deno.test("bundleWithCache: a module graph over the cap records the relative imports, not graph pending (swamp-club#3487)", async () => {
  const { recorded, graphPending, paths } = await recordedAfterOneBundle({
    reader: (p) => ({
      modules: Array.from(
        { length: MAX_SOURCE_MODULES + 1 },
        () => ({ path: p.lib, kind: "code" as const }),
      ),
      edges: [],
      missing: [],
    }),
  });
  assertEquals(recorded, [paths.entry]);
  assertEquals(graphPending, false);
});

Deno.test("bundleWithCache: a catalog write error after a good bundle forgets the earlier list, so the next scan rebuilds it (swamp-club#3487)", async () => {
  const { recorded, failed } = await recordedAfterOneBundle({
    recordThrows: true,
    seed: (p) => [p.entry, p.lib],
  });
  assertEquals(failed, 0);
  assertEquals(recorded, undefined);
});

Deno.test("bundleWithCache: a catalog write error after a good bundle does not fail the bundle (swamp-club#3487)", async () => {
  const { recorded, failed, readerCalls } = await recordedAfterOneBundle({
    recordThrows: true,
  });
  assertEquals(readerCalls, 1);
  assertEquals(failed, 0);
  assertEquals(recorded, undefined);
});

Deno.test("buildIndex: a row with no recorded modules whose source no longer declares the export is recorded, and settles (swamp-club#3487)", async () => {
  const dir = await Deno.makeTempDir({ prefix: "swamp_3487_noexport_" });
  const catalog = new ExtensionCatalogStore(join(dir, "catalog.db"));
  try {
    const modelsDir = join(dir, "extensions", "models");
    await Deno.mkdir(modelsDir, { recursive: true });
    const entry = join(modelsDir, "rec.ts");
    const helper = join(modelsDir, "helper.ts");
    await Deno.writeTextFile(
      entry,
      'import { h } from "./helper.ts";\nexport const model = { type: "@test/rec", h };\n',
    );
    await Deno.writeTextFile(helper, "export const h = 1;\n");
    const repository = () =>
      new ExtensionRepository({
        catalog,
        lockfileRepository: new LockfileRepository(join(dir, "lockfile.json")),
        repoRoot: dir,
      });
    const bundler = (_command: string, commandArgs: string[]) => {
      const out = commandArgs[commandArgs.indexOf("-o") + 1];
      Deno.writeTextFileSync(
        out,
        'export const model = { type: "@test/rec" };\n',
      );
      return { stdout: "", stderr: "", code: 0 };
    };
    const type = `@test/rec-${crypto.randomUUID().slice(0, 8)}`;
    const adapter: KindAdapter = {
      ...makeStubAdapter(new Set<string>()),
      normalizeType: () => type,
    };
    const loader = new ExtensionLoader(
      stubDenoRuntime,
      adapter,
      dir,
      undefined,
      repository(),
    );
    await withMockedCommand(bundler, () => loader.buildIndex(modelsDir));
    await withMockedCommand(bundler, () => loader.buildIndex(modelsDir));
    assertNotEquals(
      catalog.findBySourcePath(entry),
      undefined,
      "the row exists",
    );
    catalog.deleteSourceModules(entry);
    const noExport = new ExtensionLoader(
      stubDenoRuntime,
      { ...adapter, exportRegex: /(?!)/ },
      dir,
      undefined,
      repository(),
    );
    await withMockedCommand(bundler, () => noExport.buildIndex(modelsDir));
    assertEquals(
      [...catalog.findSourceModules(entry) ?? []].sort(),
      [
        entry,
        helper,
      ].sort(),
    );
    assertEquals(
      catalog.findSourceModules(helper),
      undefined,
      "a helper with no row gets no recorded modules",
    );
    const stale = await findStaleFiles({
      modelsDir,
      catalog,
      discoverFiles: () => Promise.resolve(["rec.ts"]),
      kinds: ["model"],
      repoDir: dir,
    });
    assertEquals(stale, [], "the next scan finds it fresh");
  } finally {
    catalog.close();
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
});

Deno.test("bundleWithCache: a trusted pulled bundle records nothing (swamp-club#3385)", async () => {
  const { recorded, readerCalls } = await recordedAfterOneBundle({
    pulled: true,
  });
  assertEquals(readerCalls, 0);
  assertEquals(recorded, undefined);
});

Deno.test("ExtensionLoader.isPulledSourcePath: judges the same file pulled through either spelling of a symlinked repo root", async () => {
  const base = await Deno.makeTempDir({ prefix: "pulled_origin_test_" });
  try {
    const realRepo = join(base, "real");
    const linkRepo = join(base, "link");
    const pulledDir = join(realRepo, ".swamp", "pulled-extensions", "@x", "y");
    await Deno.mkdir(pulledDir, { recursive: true });
    await Deno.writeTextFile(join(pulledDir, "hook.ts"), "");
    await Deno.mkdir(join(realRepo, "extensions"), { recursive: true });
    await Deno.writeTextFile(join(realRepo, "extensions", "local.ts"), "");
    await Deno.symlink(realRepo, linkRepo, { type: "dir" });
    const runtime: DenoRuntime = {
      ensureDeno: () => Promise.resolve("/usr/bin/false"),
      getDenoEnv: () => ({}),
    };
    for (
      const [repoDir, other] of [[linkRepo, realRepo], [realRepo, linkRepo]]
    ) {
      const loader = new ExtensionLoader(runtime, webhookKindAdapter, repoDir);
      assertEquals(
        loader.isPulledSourcePath(
          join(other, ".swamp", "pulled-extensions", "@x", "y", "hook.ts"),
        ),
        true,
      );
      assertEquals(
        loader.isPulledSourcePath(join(other, "extensions", "local.ts")),
        false,
      );
    }
  } finally {
    await Deno.remove(base, { recursive: true }).catch(() => {});
  }
});

Deno.test("ExtensionLoader.isPulledSourcePath: a repo extensions dir linked into a pulled root reads as pulled", async () => {
  const repo = await Deno.makeTempDir({ prefix: "pulled_origin_test_" });
  try {
    const pulledDir = join(repo, ".swamp", "pulled-extensions", "@x", "y");
    await Deno.mkdir(pulledDir, { recursive: true });
    await Deno.writeTextFile(join(pulledDir, "hook.ts"), "");
    await Deno.mkdir(join(repo, "extensions"), { recursive: true });
    await Deno.symlink(pulledDir, join(repo, "extensions", "webhooks"), {
      type: "dir",
    });
    const loader = new ExtensionLoader(
      {
        ensureDeno: () => Promise.resolve("/usr/bin/false"),
        getDenoEnv: () => ({}),
      },
      webhookKindAdapter,
      repo,
    );
    assertEquals(
      loader.isPulledSourcePath(
        join(repo, "extensions", "webhooks", "hook.ts"),
      ),
      true,
    );
  } finally {
    await Deno.remove(repo, { recursive: true }).catch(() => {});
  }
});

for (const pulled of [true, false]) {
  Deno.test(`load: registers the source origin for trust decisions (pulled=${pulled})`, async () => {
    const dir = await Deno.makeTempDir({ prefix: "swamp_origin_" });
    try {
      const modelsDir = pulled
        ? join(dir, ".swamp", "pulled-extensions", "@test", "ext", "models")
        : join(dir, "extensions", "models");
      await Deno.mkdir(modelsDir, { recursive: true });
      const source =
        'export const model = { type: "@test/cached", name: "cached" };\n';
      await Deno.writeTextFile(join(modelsDir, "cached.ts"), source);
      const bundleDir = join(
        dir,
        ".swamp",
        "bundles",
        bundleNamespace(modelsDir, dir),
      );
      await Deno.mkdir(bundleDir, { recursive: true });
      await Deno.writeTextFile(join(bundleDir, "cached.js"), source);

      const origins: unknown[] = [];
      const adapter: KindAdapter = {
        ...makeStubAdapter(new Set<string>()),
        normalizeType: () => "@test/cached",
        register(_type, _validated, _module, ctx) {
          origins.push(ctx.origin);
        },
      };
      const loader = new ExtensionLoader(stubDenoRuntime, adapter, dir);
      await withMockedCommand(
        () => ({ stdout: "", stderr: "simulated bundle failure", code: 1 }),
        () => loader.load(modelsDir),
      );
      assertEquals(origins, [
        pulled
          ? { kind: "pulled", extensionName: "@test/ext" }
          : { kind: "local" },
      ]);
    } finally {
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    }
  });
}

const REBUILT_BUNDLE =
  'var model = { type: "@test/item" };\nvar extension = { type: "@test/base" };\nexport { extension, model };\n';

function bundlerWriting(js: string) {
  return async (_command: string, args: string[]) => {
    await Deno.writeTextFile(args[args.indexOf("-o") + 1], js);
    return { stdout: "", stderr: "", code: 0 };
  };
}

async function withDamagedBundle(
  bundle: string,
  fn: (
    loader: ExtensionLoader,
    paths: { bundlePath: string; sourcePath: string },
  ) => Promise<void>,
): Promise<void> {
  const dir = await Deno.makeTempDir({ prefix: "swamp_6316_" });
  try {
    const paths = {
      bundlePath: join(dir, "item.js"),
      sourcePath: join(dir, "item.ts"),
    };
    await Deno.writeTextFile(paths.bundlePath, bundle);
    await Deno.writeTextFile(paths.sourcePath, "export const model = {};\n");
    const loader = new ExtensionLoader(
      stubDenoRuntime,
      makeStubAdapter(new Set()),
      dir,
    );
    await fn(loader, paths);
  } finally {
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
}

for (
  const [state, bundle] of [
    ["empty", ""],
    ["cut mid-statement", REBUILT_BUNDLE.slice(0, 20)],
    ["cut before its exports", REBUILT_BUNDLE.split("export")[0]],
  ]
) {
  Deno.test(`importBundleByPath: rebuilds a bundle that is ${state} (swamp-club#6316)`, async () => {
    await withDamagedBundle(bundle, async (loader, paths) => {
      const { result, calls } = await withMockedCommand(
        bundlerWriting(REBUILT_BUNDLE),
        () => loader.importBundleByPath(paths),
      );
      assertEquals(Object.keys(result).sort(), ["extension", "model"]);
      assertEquals(calls.length, 1);
      assertEquals(await Deno.readTextFile(paths.bundlePath), REBUILT_BUNDLE);
    });
  });
}

Deno.test("importBundleByPath: a damaged bundle that cannot be rebuilt names the source and the cause (swamp-club#6316)", async () => {
  await withDamagedBundle("", async (loader, paths) => {
    const { result: error } = await withMockedCommand(
      () => ({ stdout: "", stderr: "simulated bundle failure", code: 1 }),
      () => assertRejects(() => loader.importBundleByPath(paths), UserError),
    );
    assertStringIncludes(error.message, paths.sourcePath);
    assertStringIncludes(error.message, "simulated bundle failure");
  });
});

Deno.test("importBundleByPath: an error thrown by the source's own code is not treated as damage (swamp-club#6316)", async () => {
  await withDamagedBundle(
    'throw new TypeError("from the source");\n',
    async (loader, paths) => {
      const { calls } = await withMockedCommand(
        bundlerWriting(REBUILT_BUNDLE),
        () =>
          assertRejects(
            () => loader.importBundleByPath(paths),
            TypeError,
            "from the source",
          ),
      );
      assertEquals(calls.length, 0);
    },
  );
});

Deno.test("buildIndex: a pulled source whose bundle is blank is bundled again, not indexed as having no export (swamp-club#6316)", async () => {
  const dir = await Deno.makeTempDir({ prefix: "swamp_6316_index_" });
  try {
    const modelsDir = join(
      dir,
      ".swamp",
      "pulled-extensions",
      "@test",
      "ext",
      "models",
    );
    await Deno.mkdir(modelsDir, { recursive: true });
    await Deno.writeTextFile(
      join(modelsDir, "item.ts"),
      'export const model = { type: "@test/item" };\n',
    );
    const bundlePath = join(
      dir,
      ".swamp",
      "bundles",
      bundleNamespace(modelsDir, dir),
      "item.js",
    );
    await Deno.mkdir(join(bundlePath, ".."), { recursive: true });
    await Deno.writeTextFile(bundlePath, "");
    const loader = new ExtensionLoader(
      stubDenoRuntime,
      makeStubAdapter(new Set()),
      dir,
    );
    const { result } = await withMockedCommand(
      bundlerWriting(REBUILT_BUNDLE),
      () =>
        loader.bundleAndIndexOne({
          absolutePath: join(modelsDir, "item.ts"),
          relativePath: "item.ts",
          baseDir: modelsDir,
          trustPulledCache: true,
        }),
    );
    assertEquals(result?.fromCache, false);
    assertEquals(await Deno.readTextFile(bundlePath), REBUILT_BUNDLE);
  } finally {
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
});

Deno.test("loadSingleType: a base type and its add-on both load when their bundles are damaged (swamp-club#6316)", async () => {
  const dir = await Deno.makeTempDir({ prefix: "swamp_6316_addon_" });
  const catalog = new ExtensionCatalogStore(join(dir, "catalog.db"));
  try {
    const row = async (name: string, kind: string) => {
      const source_path = join(dir, `${name}.ts`);
      const bundle_path = join(dir, `${name}.js`);
      await Deno.writeTextFile(source_path, "export const model = {};\n");
      await Deno.writeTextFile(bundle_path, "");
      return {
        type_normalized: "@test/base",
        kind,
        bundle_path,
        source_path,
        version: "1.0.0",
        description: "",
        extends_type: kind === "extension" ? "@test/base" : "",
        source_mtime: "",
        source_fingerprint: "",
      } as ExtensionTypeRow;
    };
    const base = await row("base", "model");
    const addOn = await row("addon", "extension");
    catalog.upsert(base);
    const loaded = new Set<string>();
    const attached: string[] = [];
    const loader = new ExtensionLoader(
      stubDenoRuntime,
      {
        ...makeStubAdapter(loaded),
        findExtensionsForType: () => [addOn],
        importAndExtendBundle: async (entry, importFn) => {
          const module = await importFn({
            bundlePath: entry.bundle_path,
            sourcePath: entry.source_path,
          });
          attached.push(...Object.keys(module).sort());
        },
      },
      dir,
      undefined,
      new ExtensionRepository({
        catalog,
        lockfileRepository: new LockfileRepository(join(dir, "lockfile.json")),
        repoRoot: dir,
      }),
    );
    await withMockedCommand(
      bundlerWriting(REBUILT_BUNDLE),
      () => loader.loadSingleType("@test/base"),
    );
    assertEquals([...loaded], ["@test/base"]);
    assertEquals(attached, ["extension", "model"]);
    assertEquals(catalog.findByType("@test/base", "model") !== undefined, true);
  } finally {
    catalog.close();
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
});
