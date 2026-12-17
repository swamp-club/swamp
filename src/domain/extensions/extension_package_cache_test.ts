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

import { assert, assertEquals, assertNotEquals } from "@std/assert";
import { join, toFileUrl } from "@std/path";
import type { ExtensionManifest } from "./extension_manifest.ts";
import { assertPathEquals } from "../../infrastructure/persistence/path_test_helpers.ts";
import {
  computeFileContentHashIfExists,
  computePackageCacheHash,
  defaultPackageCacheRoot,
  ExtensionPackageCache,
  type PackageCacheHashInput,
  parseStoredArchiveIndex,
} from "./extension_package_cache.ts";

function makeManifest(
  overrides: Partial<ExtensionManifest> = {},
): ExtensionManifest {
  return {
    manifestVersion: 1,
    name: "@example/test",
    version: "2026.01.01.0",
    description: "A test extension",
    repository: "https://github.com/example/test",
    paths: { base: "typedDir" },
    workflows: [],
    models: ["my-model.ts"],
    vaults: [],
    datastores: [],
    reports: [],
    webhooks: [],
    skills: [],
    apps: [],
    include: [],
    additionalFiles: ["README.md"],
    binaries: [],
    platforms: ["linux", "darwin"],
    labels: [],
    releaseNotes: undefined,
    dependencies: [],
    ...overrides,
  };
}

async function makeHashInput(
  tmp: string,
  overrides: Partial<PackageCacheHashInput> = {},
): Promise<PackageCacheHashInput> {
  const model = join(tmp, "model.ts");
  await Deno.writeTextFile(model, "export function hi() {}\n");
  return {
    manifest: makeManifest(),
    rootDir: tmp,
    manifestDir: tmp,
    modelFilePaths: [model],
    vaultFilePaths: [],
    datastoreFilePaths: [],
    reportFilePaths: [],
    webhookFilePaths: [],
    workflowFilePaths: [],
    additionalFilePaths: [],
    binaryFilePaths: [],
    skillFilePaths: [],
    includeFilePaths: [],
    denoConfigPath: undefined,
    packageJsonPath: undefined,
    ...overrides,
  };
}

Deno.test("computePackageCacheHash: identical inputs produce identical hashes", async () => {
  const tmp = await Deno.makeTempDir();
  try {
    const input = await makeHashInput(tmp);
    const h1 = await computePackageCacheHash(input);
    const h2 = await computePackageCacheHash(input);
    assertEquals(h1, h2);
    assertEquals(h1.length, 64);
  } finally {
    await Deno.remove(tmp, { recursive: true });
  }
});

Deno.test("computePackageCacheHash: manifest name change invalidates hash", async () => {
  const tmp = await Deno.makeTempDir();
  try {
    const base = await makeHashInput(tmp);
    const changed = {
      ...base,
      manifest: makeManifest({ name: "@example/other" }),
    };
    const h1 = await computePackageCacheHash(base);
    const h2 = await computePackageCacheHash(changed);
    assertNotEquals(h1, h2);
  } finally {
    await Deno.remove(tmp, { recursive: true });
  }
});

Deno.test("computePackageCacheHash: explicit visibility invalidates cache while omission is stable", async () => {
  const tmp = await Deno.makeTempDir();
  try {
    const input = await makeHashInput(tmp);
    const omitted = await computePackageCacheHash(input);
    const explicitUndefined = await computePackageCacheHash({
      ...input,
      manifest: { ...input.manifest, visibility: undefined },
    });
    const privateHash = await computePackageCacheHash({
      ...input,
      manifest: { ...input.manifest, visibility: "private" },
    });
    const publicHash = await computePackageCacheHash({
      ...input,
      manifest: { ...input.manifest, visibility: "public" },
    });
    assertEquals(explicitUndefined, omitted);
    assertNotEquals(privateHash, omitted);
    assertNotEquals(publicHash, omitted);
    assertNotEquals(publicHash, privateHash);
  } finally {
    await Deno.remove(tmp, { recursive: true });
  }
});

Deno.test("computePackageCacheHash: a declared license joins the hash", async () => {
  const tmp = await Deno.makeTempDir();
  try {
    const input = await makeHashInput(tmp);
    const omitted = await computePackageCacheHash(input);
    const mit = await computePackageCacheHash({
      ...input,
      manifest: { ...input.manifest, license: "MIT" },
    });
    const apache = await computePackageCacheHash({
      ...input,
      manifest: { ...input.manifest, license: "Apache-2.0" },
    });
    assertNotEquals(mit, omitted);
    assertNotEquals(mit, apache);
  } finally {
    await Deno.remove(tmp, { recursive: true });
  }
});

// pinned: a manifest without minSwampVersion keeps its hash, so cached
// packages stay valid
Deno.test("computePackageCacheHash: minSwampVersion joins the hash only when declared", async () => {
  const tmp = await Deno.makeTempDir();
  try {
    const input = await makeHashInput(tmp);
    const omitted = await computePackageCacheHash(input);
    assertEquals(
      omitted,
      "f98ad53d69b8806b6a3ed87acd0400396bdc07ce32715a7d5dffe8cbff0a1eb7",
    );
    const declared = await computePackageCacheHash({
      ...input,
      manifest: { ...input.manifest, minSwampVersion: "20261211.120000.0" },
    });
    const later = await computePackageCacheHash({
      ...input,
      manifest: { ...input.manifest, minSwampVersion: "20261212.120000.0" },
    });
    assertNotEquals(declared, omitted);
    assertNotEquals(declared, later);
  } finally {
    await Deno.remove(tmp, { recursive: true });
  }
});

Deno.test("computePackageCacheHash: file content change invalidates hash", async () => {
  const tmp = await Deno.makeTempDir();
  try {
    const input = await makeHashInput(tmp);
    const h1 = await computePackageCacheHash(input);
    await Deno.writeTextFile(
      input.modelFilePaths[0],
      "export function hi() { return 1; }\n",
    );
    const h2 = await computePackageCacheHash(input);
    assertNotEquals(h1, h2);
  } finally {
    await Deno.remove(tmp, { recursive: true });
  }
});

Deno.test("computePackageCacheHash: deno config change invalidates hash", async () => {
  const tmp = await Deno.makeTempDir();
  try {
    const denoConfigPath = join(tmp, "deno.json");
    await Deno.writeTextFile(denoConfigPath, `{"compilerOptions":{}}`);
    const base = await makeHashInput(tmp, { denoConfigPath });
    const h1 = await computePackageCacheHash(base);
    await Deno.writeTextFile(
      denoConfigPath,
      `{"compilerOptions":{"strict":true}}`,
    );
    const h2 = await computePackageCacheHash(base);
    assertNotEquals(h1, h2);
  } finally {
    await Deno.remove(tmp, { recursive: true });
  }
});

Deno.test("computePackageCacheHash: resolutions the config's top-level imports give keep the hash (swamp-club#3612)", async () => {
  const tmp = await Deno.makeTempDir();
  try {
    const denoConfigPath = join(tmp, "deno.json");
    await Deno.writeTextFile(
      denoConfigPath,
      JSON.stringify({
        imports: {
          ms: "npm:ms@2.1.3",
          "@std/path": "jsr:@std/path@1",
          local: "./lib/local.ts",
        },
      }),
    );
    const base = await makeHashInput(tmp, { denoConfigPath });
    const importer = join(tmp, "model.ts");
    const withResolutions = {
      ...base,
      bareImports: [
        { importer, specifier: "ms", target: "npm:ms@2.1.3" },
        {
          importer,
          specifier: "@std/path/posix",
          target: "jsr:/@std/path@1/posix",
        },
        {
          importer,
          specifier: "local",
          target: toFileUrl(join(tmp, "lib", "local.ts")).href,
        },
        { importer, specifier: "unmapped" },
      ],
    };
    assertEquals(
      await computePackageCacheHash(withResolutions),
      await computePackageCacheHash(base),
    );
  } finally {
    await Deno.remove(tmp, { recursive: true });
  }
});

Deno.test("computePackageCacheHash: a resolution only an importMap file, scope or workspace gives changes the hash", async () => {
  const tmp = await Deno.makeTempDir();
  try {
    const denoConfigPath = join(tmp, "deno.json");
    await Deno.writeTextFile(
      denoConfigPath,
      JSON.stringify({ importMap: "./import_map.json" }),
    );
    const importer = join(tmp, "model.ts");
    const base = await makeHashInput(tmp, { denoConfigPath });
    const h1 = await computePackageCacheHash({
      ...base,
      bareImports: [{ importer, specifier: "ms", target: "npm:ms@2.1.2" }],
    });
    const h2 = await computePackageCacheHash({
      ...base,
      bareImports: [{ importer, specifier: "ms", target: "npm:ms@2.1.3" }],
    });
    assertNotEquals(h1, await computePackageCacheHash(base));
    assertNotEquals(h1, h2);
  } finally {
    await Deno.remove(tmp, { recursive: true });
  }
});

Deno.test("computePackageCacheHash: missing file still hashes deterministically", async () => {
  const tmp = await Deno.makeTempDir();
  try {
    const input = await makeHashInput(tmp, {
      modelFilePaths: [join(tmp, "does-not-exist.ts")],
    });
    const h1 = await computePackageCacheHash(input);
    const h2 = await computePackageCacheHash(input);
    assertEquals(h1, h2);
  } finally {
    await Deno.remove(tmp, { recursive: true });
  }
});

Deno.test("computePackageCacheHash: file order does not affect hash", async () => {
  const tmp = await Deno.makeTempDir();
  try {
    const a = join(tmp, "a.ts");
    const b = join(tmp, "b.ts");
    await Deno.writeTextFile(a, "a");
    await Deno.writeTextFile(b, "b");
    const input1 = await makeHashInput(tmp, { modelFilePaths: [a, b] });
    const input2 = { ...input1, modelFilePaths: [b, a] };
    const h1 = await computePackageCacheHash(input1);
    const h2 = await computePackageCacheHash(input2);
    assertEquals(h1, h2);
  } finally {
    await Deno.remove(tmp, { recursive: true });
  }
});

Deno.test("computePackageCacheHash: same files under different roots produce identical hashes", async () => {
  const tmp1 = await Deno.makeTempDir();
  const tmp2 = await Deno.makeTempDir();
  try {
    const content = "export function hi() {}\n";
    await Deno.writeTextFile(join(tmp1, "model.ts"), content);
    await Deno.writeTextFile(join(tmp2, "model.ts"), content);
    const input1 = await makeHashInput(tmp1);
    const input2 = await makeHashInput(tmp2);
    const h1 = await computePackageCacheHash(input1);
    const h2 = await computePackageCacheHash(input2);
    assertEquals(h1, h2);
  } finally {
    await Deno.remove(tmp1, { recursive: true });
    await Deno.remove(tmp2, { recursive: true });
  }
});

Deno.test("ExtensionPackageCache: get returns null when entry absent", async () => {
  const tmp = await Deno.makeTempDir();
  try {
    const cache = new ExtensionPackageCache(
      join(tmp, "packages"),
      "20261006.1",
    );
    const got = await cache.get("deadbeef");
    assertEquals(got, null);
  } finally {
    await Deno.remove(tmp, { recursive: true });
  }
});

Deno.test("ExtensionPackageCache: put writes and get retrieves", async () => {
  const tmp = await Deno.makeTempDir();
  try {
    const cache = new ExtensionPackageCache(
      join(tmp, "packages"),
      "20261006.1",
    );
    const bytes = new Uint8Array([0x1f, 0x8b, 0x01, 0x02, 0x03]);
    await cache.put("abcd1234", bytes, {
      extensionName: "@example/test",
      extensionVersion: "2026.01.01.0",
      rubricVersion: 1,
    });

    const got = await cache.get("abcd1234");
    assert(got !== null);
    assertEquals(got.archiveBytes, bytes);
    assertEquals(got.metadata.extensionName, "@example/test");
    assertEquals(got.metadata.extensionVersion, "2026.01.01.0");
    assertEquals(got.metadata.rubricVersion, 1);
    assertEquals(got.metadata.archiveSize, bytes.length);
  } finally {
    await Deno.remove(tmp, { recursive: true });
  }
});

Deno.test("ExtensionPackageCache: get returns null for corrupt metadata", async () => {
  const tmp = await Deno.makeTempDir();
  try {
    const cache = new ExtensionPackageCache(
      join(tmp, "packages"),
      "20261006.1",
    );
    const entry = cache.entryDir("abc");
    await Deno.mkdir(entry, { recursive: true });
    await Deno.writeFile(join(entry, "extension.tar.gz"), new Uint8Array([1]));
    await Deno.writeTextFile(join(entry, "metadata.json"), "not json");

    const got = await cache.get("abc");
    assertEquals(got, null);
  } finally {
    await Deno.remove(tmp, { recursive: true });
  }
});

Deno.test("ExtensionPackageCache: an entry is reused only by the swamp version that wrote it", async () => {
  const tmp = await Deno.makeTempDir();
  try {
    const root = join(tmp, "packages");
    const bytes = new Uint8Array([0x1f, 0x8b, 0x01]);
    const extras = {
      extensionName: "@example/test",
      extensionVersion: "2026.01.01.0",
      rubricVersion: 1,
    };
    const written = await new ExtensionPackageCache(root, "20261006.1").put(
      "abcd1234",
      bytes,
      extras,
    );
    assertEquals(written.swampVersion, "20261006.1");

    assert(
      (await new ExtensionPackageCache(root, "20261006.1").get("abcd1234")) !==
        null,
    );
    assertEquals(
      await new ExtensionPackageCache(root, "20261007.1").get("abcd1234"),
      null,
    );
  } finally {
    await Deno.remove(tmp, { recursive: true });
  }
});

Deno.test("ExtensionPackageCache: an entry written before entries recorded a version is a miss", async () => {
  const tmp = await Deno.makeTempDir();
  try {
    const cache = new ExtensionPackageCache(
      join(tmp, "packages"),
      "20261006.1",
    );
    const entry = cache.entryDir("abc");
    await Deno.mkdir(entry, { recursive: true });
    await Deno.writeFile(join(entry, "extension.tar.gz"), new Uint8Array([1]));
    await Deno.writeTextFile(
      join(entry, "metadata.json"),
      JSON.stringify({
        hash: "abc",
        extensionName: "@example/test",
        extensionVersion: "2026.01.01.0",
        archiveSize: 1,
        cachedAt: "2026-10-01T00:00:00.000Z",
        rubricVersion: 3,
      }),
    );

    assertEquals(await cache.get("abc"), null);
  } finally {
    await Deno.remove(tmp, { recursive: true });
  }
});

Deno.test("defaultPackageCacheRoot: returns canonical path under .swamp", () => {
  const root = defaultPackageCacheRoot("/tmp/repo");
  assertPathEquals(root, "/tmp/repo/.swamp/cache/packages");
});

Deno.test("computeFileContentHashIfExists: returns null for a missing file and tracks content", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const path = join(dir, "upstream_extensions.json");
    assertEquals(await computeFileContentHashIfExists(path), null);

    await Deno.writeTextFile(path, "{}");
    const first = await computeFileContentHashIfExists(path);
    assertEquals(await computeFileContentHashIfExists(path), first);

    await Deno.writeTextFile(path, '{"@acme/a":{}}');
    assertNotEquals(await computeFileContentHashIfExists(path), first);
  } finally {
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
});

Deno.test("computePackageCacheHash: the CI layout (repo dir is the extension dir) hashes the same from any parent, unlike a sibling repo dir", async () => {
  const parentA = await Deno.makeTempDir();
  const parentB = await Deno.makeTempDir();
  try {
    const hashes: string[] = [];
    for (const parent of [parentA, parentB]) {
      const ext = join(parent, "ext");
      await Deno.mkdir(ext);
      const model = join(ext, "model.ts");
      await Deno.writeTextFile(model, "export function hi() {}\n");
      hashes.push(
        await computePackageCacheHash(
          await makeHashInput(ext, { rootDir: ext, modelFilePaths: [model] }),
        ),
      );
    }
    assertEquals(hashes[0], hashes[1]);

    // The same files hashed from the parent directory, as a sibling swamp
    // repo would, label them by a different relative path.
    const ext = join(parentA, "ext");
    const sibling = await computePackageCacheHash(
      await makeHashInput(ext, {
        rootDir: parentA,
        modelFilePaths: [join(ext, "model.ts")],
      }),
    );
    assertNotEquals(sibling, hashes[0]);
  } finally {
    await Deno.remove(parentA, { recursive: true }).catch(() => {});
    await Deno.remove(parentB, { recursive: true }).catch(() => {});
  }
});

Deno.test("computePackageCacheHash: the quality.yaml sidecar beside the manifest joins the hash", async () => {
  const tmp = await Deno.makeTempDir();
  try {
    const without = await computePackageCacheHash(await makeHashInput(tmp));
    assertEquals(
      without,
      await computePackageCacheHash(await makeHashInput(tmp)),
    );
    await Deno.writeTextFile(
      join(tmp, "quality.yaml"),
      "version: 1\naccept:\n  - rule: bare-specifiers\n    reason: scored locally\n",
    );
    const withSidecar = await computePackageCacheHash(await makeHashInput(tmp));
    assertNotEquals(without, withSidecar);

    await Deno.writeTextFile(
      join(tmp, "quality.yaml"),
      "version: 1\naccept:\n  - rule: bare-specifiers\n    reason: a different reason\n",
    );
    const changed = await computePackageCacheHash(await makeHashInput(tmp));
    assertNotEquals(withSidecar, changed);
  } finally {
    await Deno.remove(tmp, { recursive: true }).catch(() => {});
  }
});

Deno.test("parseStoredArchiveIndex: keeps a well-formed index and drops any other value (swamp-club#3456)", () => {
  const good = {
    sources: [{
      kindDir: "models",
      fileName: "a.ts",
      kind: "model",
      typeNormalized: "@acme/a",
    }],
    failures: [{ kindDir: "models", fileName: "b.ts", reason: "boom" }],
  };
  assertEquals(parseStoredArchiveIndex(good), good);
  for (
    const bad of [
      undefined,
      null,
      "index",
      { sources: [] },
      { sources: "x", failures: [] },
      { sources: [{ kindDir: "models", fileName: "a.ts" }], failures: [] },
      { sources: [], failures: [{ kindDir: "models", fileName: 1 }] },
    ]
  ) {
    assertEquals(parseStoredArchiveIndex(bad), undefined, JSON.stringify(bad));
  }
});

Deno.test("computePackageCacheHash: a symlinked file is hashed by its path alone, never read (swamp-club#3421)", async () => {
  const tmp = await Deno.makeTempDir();
  try {
    const target = join(tmp, "target.md");
    await Deno.writeTextFile(target, "one");
    const link = join(tmp, "notes.md");
    await Deno.symlink(target, link, { type: "file" });
    const input = await makeHashInput(tmp, {
      additionalFilePaths: [link],
      symlinkedPaths: new Set([link]),
    });

    const before = await computePackageCacheHash(input);
    await Deno.writeTextFile(target, "two");
    const after = await computePackageCacheHash(input);

    assertEquals(after, before);
  } finally {
    await Deno.remove(tmp, { recursive: true });
  }
});

Deno.test("computePackageCacheHash: an empty symlinked set hashes as before the field existed", async () => {
  const tmp = await Deno.makeTempDir();
  try {
    const input = await makeHashInput(tmp);
    assertEquals(
      await computePackageCacheHash({ ...input, symlinkedPaths: new Set() }),
      await computePackageCacheHash(input),
    );
  } finally {
    await Deno.remove(tmp, { recursive: true });
  }
});

Deno.test("computePackageCacheHash: reinstalling a package.json dependency at another version changes the hash (swamp-club#3630)", async () => {
  const tmp = await Deno.makeTempDir();
  try {
    const importer = join(tmp, "model.ts");
    const base = await makeHashInput(tmp, {});
    const installed = (version: string) => ({
      ...base,
      bareImports: [{
        importer,
        specifier: "ms",
        target: `npm:ms@${version}`,
        installedVersion: version,
        declared: "npm:ms@^2.1.0",
      }],
    });
    const h1 = await computePackageCacheHash(installed("2.1.2"));
    assertNotEquals(h1, await computePackageCacheHash(base));
    assertNotEquals(h1, await computePackageCacheHash(installed("2.1.3")));
    assertEquals(h1, await computePackageCacheHash(installed("2.1.2")));
  } finally {
    await Deno.remove(tmp, { recursive: true });
  }
});

Deno.test("computePackageCacheHash: the lock the bundler honours joins the hash, and no lock leaves it unchanged (swamp-club#3662)", async () => {
  const tmp = await Deno.makeTempDir();
  try {
    const lockPath = join(tmp, "deno.lock");
    const without = await computePackageCacheHash(await makeHashInput(tmp));
    assertEquals(
      await computePackageCacheHash({ ...await makeHashInput(tmp), lockPath }),
      without,
    );

    await Deno.writeTextFile(
      lockPath,
      JSON.stringify({ version: "5", specifiers: { "npm:ms@2": "2.0.0" } }),
    );
    const locked = await computePackageCacheHash({
      ...await makeHashInput(tmp),
      lockPath,
    });
    assertNotEquals(without, locked);

    await Deno.writeTextFile(
      lockPath,
      JSON.stringify({ version: "5", specifiers: { "npm:ms@2": "2.1.3" } }),
    );
    const bumped = await computePackageCacheHash({
      ...await makeHashInput(tmp),
      lockPath,
    });
    assertNotEquals(locked, bumped);
  } finally {
    await Deno.remove(tmp, { recursive: true }).catch(() => {});
  }
});

Deno.test("computePackageCacheHash: a lockless range that resolves to a new version misses the cache (swamp-club#3970)", async () => {
  const tmp = await Deno.makeTempDir();
  try {
    const graph = (version: string) => ({
      packageVersions: {
        "npm:ms@^2": { specifier: `npm:ms@${version}` },
      },
      unaudited: [],
    });
    const today = await computePackageCacheHash(
      await makeHashInput(tmp, { graphDependencies: graph("2.1.3") }),
    );
    const tomorrow = await computePackageCacheHash(
      await makeHashInput(tmp, { graphDependencies: graph("2.1.4") }),
    );
    assertNotEquals(today, tomorrow);
    const lockPath = join(tmp, "deno.lock");
    await Deno.writeTextFile(lockPath, "{}\n");
    assertEquals(
      await computePackageCacheHash(
        await makeHashInput(tmp, {
          lockPath,
          graphDependencies: graph("2.1.3"),
        }),
      ),
      await computePackageCacheHash(
        await makeHashInput(tmp, {
          lockPath,
          graphDependencies: graph("2.1.4"),
        }),
      ),
    );
  } finally {
    await Deno.remove(tmp, { recursive: true });
  }
});

Deno.test("computePackageCacheHash: exact pins, installed copies and zod keep an extension's hash (swamp-club#3970)", async () => {
  const tmp = await Deno.makeTempDir();
  try {
    const without = await computePackageCacheHash(await makeHashInput(tmp));
    const withGraph = await computePackageCacheHash(
      await makeHashInput(tmp, {
        graphDependencies: {
          packageVersions: {
            "npm:ms@2.1.3": { specifier: "npm:ms@2.1.3" },
            "npm:pkg@^1": { specifier: "npm:pkg@1.4.0", installed: true },
            "npm:zod@4": { specifier: "npm:zod@4.3.6" },
          },
          unaudited: [],
        },
      }),
    );
    assertEquals(withGraph, without);
  } finally {
    await Deno.remove(tmp, { recursive: true });
  }
});

Deno.test("ExtensionPackageCache: the minSwampVersion guard's record round-trips, and a malformed one is dropped", async () => {
  const tmp = await Deno.makeTempDir();
  try {
    const cache = new ExtensionPackageCache(
      join(tmp, "packages"),
      "20261218.1",
    );
    const extras = {
      extensionName: "@example/test",
      extensionVersion: "2026.01.01.0",
      rubricVersion: 1,
    };
    const bytes = new Uint8Array([0x1f, 0x8b, 0x01]);
    for (
      const guard of [
        { filled: { version: "20261218.101500.0", field: "transition.limit" } },
        { filled: null },
      ]
    ) {
      await cache.put("guarded", bytes, {
        ...extras,
        minSwampVersionGuard: guard,
      });
      assertEquals(
        (await cache.get("guarded"))?.metadata.minSwampVersionGuard,
        guard,
      );
    }
    await cache.put("plain", bytes, extras);
    assertEquals(
      "minSwampVersionGuard" in (await cache.get("plain"))!.metadata,
      false,
    );
    const metadataPath = join(tmp, "packages", "plain", "metadata.json");
    const metadata = JSON.parse(await Deno.readTextFile(metadataPath));
    for (const bad of [{ filled: "x" }, { filled: { version: 1 } }, "x"]) {
      await Deno.writeTextFile(
        metadataPath,
        JSON.stringify({ ...metadata, minSwampVersionGuard: bad }),
      );
      assertEquals(
        "minSwampVersionGuard" in (await cache.get("plain"))!.metadata,
        false,
      );
    }
  } finally {
    await Deno.remove(tmp, { recursive: true }).catch(() => {});
  }
});
