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
import {
  createAutoResolveInstallerAdapter,
  createAutoResolveOutputAdapter,
} from "../src/cli/auto_resolver_adapters.ts";
import {
  ExtensionAutoResolver,
  type FailedLocalSource,
} from "../src/domain/extensions/extension_auto_resolver.ts";
import { ExtensionCatalogStore } from "../src/infrastructure/persistence/extension_catalog_store.ts";
import { canonicalizePath } from "../src/infrastructure/persistence/canonicalize_path.ts";
import { ExtensionRepository } from "../src/infrastructure/persistence/extension_repository.ts";
import { LockfileRepository } from "../src/infrastructure/persistence/lockfile_repository.ts";
import type { DenoRuntime } from "../src/domain/runtime/deno_runtime.ts";

const stubDenoRuntime: DenoRuntime = {
  ensureDeno: () => Promise.resolve("/usr/bin/false"),
  getDenoEnv: () => Deno.env.toObject(),
};

Deno.test("integration: auto-resolver emits localSourceFailed when failed local source contains the type", async () => {
  const tmpDir = await Deno.makeTempDir({
    prefix: "swamp_issue_1672_match_",
  });
  try {
    const repoDir = tmpDir;
    await ensureDir(join(repoDir, ".swamp"));
    await ensureDir(join(repoDir, "extensions", "models"));

    const sourceFile = join(
      repoDir,
      "extensions",
      "models",
      "broken_model.ts",
    );
    await Deno.writeTextFile(
      sourceFile,
      `export const model = { type: "@repro/broken-model" };`,
    );

    const catalogPath = join(repoDir, ".swamp", "_extension_catalog.db");
    const catalog = new ExtensionCatalogStore(catalogPath);
    catalog.upsertWithIdentity({
      source_path: sourceFile,
      type_normalized: "",
      kind: "model",
      bundle_path: "",
      version: "0.0.0",
      description: "",
      extends_type: "",
      source_mtime: "",
      source_fingerprint: "",
      state: "BundleBuildFailed",
      last_error: "deno bundle failed: npm dep not found",
      extension_name: "@local/test-repo",
      extension_version: "0.0.0",
    });
    catalog.markPopulated("model");

    const lockfilePath = join(repoDir, "upstream_extensions.json");
    await Deno.writeTextFile(lockfilePath, "{}");
    const lockfileRepository = await LockfileRepository.create(lockfilePath);
    const repository = new ExtensionRepository({
      catalog,
      lockfileRepository,
      repoRoot: repoDir,
    });

    const outputCalls: string[] = [];
    const output = createAutoResolveOutputAdapter("json");
    const wrappedOutput = {
      ...output,
      localSourceFailed(type: string, failure: FailedLocalSource) {
        outputCalls.push(
          `localSourceFailed:${type}:${failure.file}:${failure.error}`,
        );
        output.localSourceFailed(type, failure);
      },
      collectiveNotTrusted(collective: string, type: string) {
        outputCalls.push(`collectiveNotTrusted:${collective}:${type}`);
        output.collectiveNotTrusted(collective, type);
      },
    };

    const installer = createAutoResolveInstallerAdapter({
      getExtension: () => Promise.resolve(null),
      downloadArchive: () => Promise.reject(new Error("unreachable")),
      getChecksum: () => Promise.resolve(null),
      lockfilePath,
      repoDir,
      denoRuntime: stubDenoRuntime,
      repository,
    });

    const resolver = new ExtensionAutoResolver({
      allowedCollectives: [],
      extensionLookup: {
        getExtension: () => Promise.resolve(null),
        searchExtensions: () => Promise.resolve({ extensions: [] }),
      },
      extensionInstaller: installer,
      output: wrappedOutput,
    });

    const jsonLines: string[] = [];
    const origLog = console.log;
    console.log = (msg: string) => jsonLines.push(msg);
    let result: boolean;
    try {
      result = await resolver.resolve("@repro/broken-model");
    } finally {
      console.log = origLog;
    }
    const relativeFile = join("extensions", "models", "broken_model.ts");
    assertEquals(result, false);
    assertEquals(outputCalls, [
      `localSourceFailed:@repro/broken-model:${relativeFile}:deno bundle failed: npm dep not found`,
    ]);
    assertEquals(jsonLines.length, 1);
    assertEquals(JSON.parse(jsonLines[0]), {
      event: "auto_resolve",
      status: "failed",
      type: "@repro/broken-model",
      reason: "local_source_failed",
      file: relativeFile,
      error: "deno bundle failed: npm dep not found",
    });
  } finally {
    await Deno.remove(tmpDir, { recursive: true }).catch(() => {});
  }
});

Deno.test("integration: auto-resolver emits collectiveNotTrusted when failed local source does NOT contain the type", async () => {
  const tmpDir = await Deno.makeTempDir({
    prefix: "swamp_issue_1672_nomatch_",
  });
  try {
    const repoDir = tmpDir;
    await ensureDir(join(repoDir, ".swamp"));
    await ensureDir(join(repoDir, "extensions", "models"));

    const sourceFile = join(
      repoDir,
      "extensions",
      "models",
      "other_model.ts",
    );
    await Deno.writeTextFile(
      sourceFile,
      `export const model = { type: "@other/something-else" };`,
    );

    const catalogPath = join(repoDir, ".swamp", "_extension_catalog.db");
    const catalog = new ExtensionCatalogStore(catalogPath);
    catalog.upsertWithIdentity({
      source_path: sourceFile,
      type_normalized: "",
      kind: "model",
      bundle_path: "",
      version: "0.0.0",
      description: "",
      extends_type: "",
      source_mtime: "",
      source_fingerprint: "",
      state: "BundleBuildFailed",
      last_error: "deno bundle failed: npm dep not found",
      extension_name: "@local/test-repo",
      extension_version: "0.0.0",
    });
    catalog.markPopulated("model");

    const lockfilePath = join(repoDir, "upstream_extensions.json");
    await Deno.writeTextFile(lockfilePath, "{}");
    const lockfileRepository = await LockfileRepository.create(lockfilePath);
    const repository = new ExtensionRepository({
      catalog,
      lockfileRepository,
      repoRoot: repoDir,
    });

    const outputCalls: string[] = [];
    const output = createAutoResolveOutputAdapter("json");
    const wrappedOutput = {
      ...output,
      localSourceFailed(type: string, failure: FailedLocalSource) {
        outputCalls.push(
          `localSourceFailed:${type}:${failure.file}:${failure.error}`,
        );
        output.localSourceFailed(type, failure);
      },
      collectiveNotTrusted(collective: string, type: string) {
        outputCalls.push(`collectiveNotTrusted:${collective}:${type}`);
        output.collectiveNotTrusted(collective, type);
      },
    };

    const installer = createAutoResolveInstallerAdapter({
      getExtension: () => Promise.resolve(null),
      downloadArchive: () => Promise.reject(new Error("unreachable")),
      getChecksum: () => Promise.resolve(null),
      lockfilePath,
      repoDir,
      denoRuntime: stubDenoRuntime,
      repository,
    });

    const resolver = new ExtensionAutoResolver({
      allowedCollectives: [],
      extensionLookup: {
        getExtension: () => Promise.resolve(null),
        searchExtensions: () => Promise.resolve({ extensions: [] }),
      },
      extensionInstaller: installer,
      output: wrappedOutput,
    });

    const result = await resolver.resolve("@unrelated/widget");
    assertEquals(result, false);
    assertEquals(outputCalls, [
      "collectiveNotTrusted:unrelated:@unrelated/widget",
    ]);
  } finally {
    await Deno.remove(tmpDir, { recursive: true }).catch(() => {});
  }
});

Deno.test("integration: auto-resolver emits localSourceFailed for ValidationFailed state too", async () => {
  const tmpDir = await Deno.makeTempDir({
    prefix: "swamp_issue_1672_valfail_",
  });
  try {
    const repoDir = tmpDir;
    await ensureDir(join(repoDir, ".swamp"));
    await ensureDir(join(repoDir, "extensions", "models"));

    const sourceFile = join(
      repoDir,
      "extensions",
      "models",
      "bad_schema.ts",
    );
    await Deno.writeTextFile(
      sourceFile,
      `export const model = { type: "@myns/bad-schema" };`,
    );

    const catalogPath = join(repoDir, ".swamp", "_extension_catalog.db");
    const catalog = new ExtensionCatalogStore(catalogPath);
    catalog.upsertWithIdentity({
      source_path: sourceFile,
      type_normalized: "",
      kind: "model",
      bundle_path: "/some/bundle.js",
      version: "0.0.0",
      description: "",
      extends_type: "",
      source_mtime: "",
      source_fingerprint: "",
      state: "ValidationFailed",
      last_error: "missing required export",
      extension_name: "@local/test-repo",
      extension_version: "0.0.0",
    });
    catalog.markPopulated("model");

    const lockfilePath = join(repoDir, "upstream_extensions.json");
    await Deno.writeTextFile(lockfilePath, "{}");
    const lockfileRepository = await LockfileRepository.create(lockfilePath);
    const repository = new ExtensionRepository({
      catalog,
      lockfileRepository,
      repoRoot: repoDir,
    });

    const outputCalls: string[] = [];
    const output = createAutoResolveOutputAdapter("json");
    const wrappedOutput = {
      ...output,
      localSourceFailed(type: string, failure: FailedLocalSource) {
        outputCalls.push(
          `localSourceFailed:${type}:${failure.file}:${failure.error}`,
        );
        output.localSourceFailed(type, failure);
      },
      collectiveNotTrusted(collective: string, type: string) {
        outputCalls.push(`collectiveNotTrusted:${collective}:${type}`);
        output.collectiveNotTrusted(collective, type);
      },
    };

    const installer = createAutoResolveInstallerAdapter({
      getExtension: () => Promise.resolve(null),
      downloadArchive: () => Promise.reject(new Error("unreachable")),
      getChecksum: () => Promise.resolve(null),
      lockfilePath,
      repoDir,
      denoRuntime: stubDenoRuntime,
      repository,
    });

    const resolver = new ExtensionAutoResolver({
      allowedCollectives: [],
      extensionLookup: {
        getExtension: () => Promise.resolve(null),
        searchExtensions: () => Promise.resolve({ extensions: [] }),
      },
      extensionInstaller: installer,
      output: wrappedOutput,
    });

    const result = await resolver.resolve("@myns/bad-schema");
    assertEquals(result, false);
    assertEquals(outputCalls, [
      `localSourceFailed:@myns/bad-schema:${
        join("extensions", "models", "bad_schema.ts")
      }:missing required export`,
    ]);
  } finally {
    await Deno.remove(tmpDir, { recursive: true }).catch(() => {});
  }
});

const BROKEN = "\n  oops oops\n};\n";

for (
  const { name, kind, file, source, owner, installs } of [
    {
      name: "a behavior with a syntax error",
      kind: "model" as const,
      file: "extensions/models/item.ts",
      source: `export const model = {\n  type: "@swamp/Factory/item",${BROKEN}`,
      owner: "@local/repo",
      installs: false,
    },
    {
      name: "a vault with a syntax error",
      kind: "vault" as const,
      file: "extensions/vaults/item.ts",
      source: `export const vault = {\n  type: "@swamp/factory/item",${BROKEN}`,
      owner: "@local/repo",
      installs: false,
    },
    {
      name: "a failed source with no owner recorded",
      kind: "model" as const,
      file: "extensions/models/item.ts",
      source: `export const model = { type: "@swamp/factory/item" };`,
      owner: "",
      installs: false,
    },
    {
      name: "an add-on to the type",
      kind: "model" as const,
      file: "extensions/models/addon.ts",
      source:
        `export const extension = {\n  type: "@swamp/factory/item",${BROKEN}`,
      owner: "@local/repo",
      installs: true,
    },
    {
      name: "a source that only mentions the type",
      kind: "model" as const,
      file: "extensions/models/caller.ts",
      source:
        `export const model = {\n  type: "@me/caller", calls: "@swamp/factory/item",${BROKEN}`,
      owner: "@local/repo",
      installs: true,
    },
    {
      name: "a pulled source",
      kind: "model" as const,
      file: ".swamp/pulled-extensions/@swamp/old/models/item.ts",
      source: `export const model = { type: "@swamp/factory/item" };`,
      owner: "",
      installs: true,
    },
  ]
) {
  Deno.test(`integration: ${name} that failed to build ${installs ? "does not block" : "blocks"} the registry for a trusted collective (swamp-club#6316)`, async () => {
    const repoDir = await Deno.makeTempDir({ prefix: "swamp_6316_trusted_" });
    const catalog = new ExtensionCatalogStore(
      join(repoDir, "_extension_catalog.db"),
    );
    try {
      const sourcePath = join(repoDir, ...file.split("/"));
      await ensureDir(dirname(sourcePath));
      await Deno.writeTextFile(sourcePath, source);
      catalog.upsertWithIdentity({
        source_path: canonicalizePath(sourcePath),
        type_normalized: "",
        kind,
        bundle_path: "",
        version: "",
        description: "",
        extends_type: "",
        source_mtime: "",
        source_fingerprint: "",
        state: "BundleBuildFailed",
        last_error: "deno bundle failed",
        extension_name: owner,
        extension_version: "",
      });
      const lockfilePath = join(repoDir, "upstream_extensions.json");
      const lookups: string[] = [];
      const reported: string[] = [];
      const resolver = new ExtensionAutoResolver({
        allowedCollectives: ["swamp"],
        extensionLookup: {
          getExtension: (n) => {
            lookups.push(n);
            return Promise.resolve(null);
          },
          searchExtensions: () => Promise.resolve({ extensions: [] }),
        },
        extensionInstaller: createAutoResolveInstallerAdapter({
          getExtension: () => Promise.resolve(null),
          downloadArchive: () => Promise.reject(new Error("unreachable")),
          getChecksum: () => Promise.resolve(null),
          lockfilePath,
          repoDir,
          denoRuntime: stubDenoRuntime,
          repository: new ExtensionRepository({
            catalog,
            lockfileRepository: new LockfileRepository(lockfilePath),
            repoRoot: repoDir,
          }),
        }),
        output: {
          ...createAutoResolveOutputAdapter("json"),
          searching: () => {},
          notFound: () => {},
          localSourceFailed: (_type, failure) => {
            reported.push(failure.error);
          },
        },
      });

      assertEquals(await resolver.resolve("@swamp/factory/item"), false);
      assertEquals(lookups.length > 0, installs);
      assertEquals(reported, installs ? [] : ["deno bundle failed"]);
    } finally {
      catalog.close();
      await Deno.remove(repoDir, { recursive: true }).catch(() => {});
    }
  });
}
