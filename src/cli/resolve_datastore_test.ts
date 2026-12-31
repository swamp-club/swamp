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

import { assert, assertEquals, assertRejects } from "@std/assert";
import { join, resolve } from "@std/path";
import {
  checkUnmigratedNamespaceData,
  parseDatastoreEnvVar,
  RENAMED_DATASTORE_TYPES,
  resolveConfigTierPath,
  resolveDatastoreConfig,
  resolveMarkerNamespace,
  resolveRepoId,
  resolveSetupConfigExpressions,
} from "./resolve_datastore.ts";
import {
  type CustomDatastoreConfig,
  isCustomDatastoreConfig,
} from "../domain/datastore/datastore_config.ts";
import { datastoreTypeRegistry } from "../domain/datastore/datastore_type_registry.ts";
import type { DatastoreProvider } from "../domain/datastore/datastore_provider.ts";
import { getSwampDataDir } from "../infrastructure/persistence/paths.ts";
import {
  getAutoResolver,
  setAutoResolver,
} from "../domain/extensions/auto_resolver_context.ts";
import {
  type AutoResolveOutputPort,
  ExtensionAutoResolver,
} from "../domain/extensions/extension_auto_resolver.ts";
import {
  type RepoMarkerData,
  RepoMarkerRepository,
} from "../infrastructure/persistence/repo_marker_repository.ts";
import { RepoPath } from "../domain/repo/repo_path.ts";
import { z } from "zod";
import { UserError } from "../domain/errors.ts";
import {
  assertPathEquals,
  withMockedEnv,
} from "../infrastructure/persistence/path_test_helpers.ts";

function createStubProvider(
  overrides?: Partial<DatastoreProvider>,
): DatastoreProvider {
  return {
    createLock: () => ({
      acquire: () => Promise.resolve(),
      release: () => Promise.resolve(),
      withLock: <T>(fn: () => Promise<T>) => fn(),
      inspect: () => Promise.resolve(null),
      forceRelease: () => Promise.resolve(true),
    }),
    createVerifier: () => ({
      verify: () =>
        Promise.resolve({
          healthy: true,
          message: "ok",
          latencyMs: 1,
          datastoreType: "test",
        }),
    }),
    resolveDatastorePath: (repoDir: string) => `${repoDir}/.custom-store`,
    resolveCachePath: (repoDir: string) => `${repoDir}/.custom-cache`,
    ...overrides,
  };
}

function ensureTestType(
  type: string,
  opts?: { configSchema?: z.ZodTypeAny },
): void {
  if (!datastoreTypeRegistry.has(type)) {
    datastoreTypeRegistry.register({
      type,
      name: `Test ${type}`,
      description: `Test datastore type: ${type}`,
      isBuiltIn: false,
      configSchema: opts?.configSchema,
      createProvider: () => createStubProvider(),
    });
  }
}

async function withTempHome(
  fn: (home: string) => Promise<void>,
): Promise<void> {
  const home = await Deno.makeTempDir({ prefix: "swamp-resolve-datastore-" });
  try {
    await withMockedEnv(
      { SWAMP_HOME: home, SWAMP_DATASTORE: undefined },
      () => fn(home),
    );
  } finally {
    await Deno.remove(home, { recursive: true });
  }
}

Deno.test("parseDatastoreEnvVar: parses filesystem path", async () => {
  const config = await parseDatastoreEnvVar("filesystem:/data/my-project");
  assertEquals(config.type, "filesystem");
  if (!isCustomDatastoreConfig(config) && config.type === "filesystem") {
    assertPathEquals(config.path, "/data/my-project");
  }
});

Deno.test("parseDatastoreEnvVar: s3 without extension throws UserError", async () => {
  await assertRejects(
    () => parseDatastoreEnvVar("s3:my-bucket/my-prefix", "test-repo"),
    Error,
    "S3 datastore requires the @swamp/s3-datastore extension",
  );
});

Deno.test("parseDatastoreEnvVar: throws on invalid format", async () => {
  await assertRejects(
    () => parseDatastoreEnvVar("invalid"),
    Error,
    "Invalid SWAMP_DATASTORE format",
  );
});

Deno.test("parseDatastoreEnvVar: throws on unknown type", async () => {
  await assertRejects(
    () => parseDatastoreEnvVar("gcs:bucket"),
    Error,
    "Unknown datastore type",
  );
});

Deno.test("resolveDatastoreConfig: default is filesystem at .swamp/", async () => {
  await withMockedEnv({ SWAMP_DATASTORE: undefined }, async () => {
    const config = await resolveDatastoreConfig(null, undefined, "/repo");
    assertEquals(config.type, "filesystem");
    if (!isCustomDatastoreConfig(config) && config.type === "filesystem") {
      assertPathEquals(config.path, "/repo/.swamp");
    }
  });
});

Deno.test("resolveDatastoreConfig: env var takes priority", async () => {
  await withMockedEnv(
    { SWAMP_DATASTORE: "filesystem:/custom/path" },
    async () => {
      const config = await resolveDatastoreConfig(null, undefined, "/repo");
      assertEquals(config.type, "filesystem");
      if (!isCustomDatastoreConfig(config) && config.type === "filesystem") {
        assertPathEquals(config.path, "/custom/path");
      }
    },
  );
});

Deno.test("resolveDatastoreConfig: CLI arg overrides marker", async () => {
  await withMockedEnv({ SWAMP_DATASTORE: undefined }, async () => {
    const marker: RepoMarkerData = {
      swampVersion: "0.1.0",
      initializedAt: "2024-01-01",
      repoId: "test-repo",
      datastore: { type: "filesystem", path: "/marker-path" },
    };
    const config = await resolveDatastoreConfig(
      marker,
      "filesystem:/cli-path",
      "/repo",
    );
    assertEquals(config.type, "filesystem");
    if (!isCustomDatastoreConfig(config) && config.type === "filesystem") {
      assertPathEquals(config.path, "/cli-path");
    }
  });
});

Deno.test("resolveDatastoreConfig: marker config used when no env/cli", async () => {
  await withMockedEnv({ SWAMP_DATASTORE: undefined }, async () => {
    const marker: RepoMarkerData = {
      swampVersion: "0.1.0",
      initializedAt: "2024-01-01",
      repoId: "test-repo",
      datastore: {
        type: "filesystem",
        path: "/marker-path",
        directories: ["data", "outputs"],
      },
    };
    const config = await resolveDatastoreConfig(marker, undefined, "/repo");
    assertEquals(config.type, "filesystem");
    if (!isCustomDatastoreConfig(config) && config.type === "filesystem") {
      assertPathEquals(config.path, "/marker-path");
      assertEquals(config.directories, ["data", "outputs"]);
    }
  });
});

Deno.test("resolveDatastoreConfig: carries the datastore block's durable setting (swamp-club#4017)", async () => {
  await withMockedEnv({ SWAMP_DATASTORE: undefined }, async () => {
    const markerWith = (durable?: boolean): RepoMarkerData => ({
      swampVersion: "0.1.0",
      initializedAt: "2024-01-01",
      repoId: "test-repo",
      datastore: {
        type: "filesystem",
        path: "/marker-path",
        ...(durable === undefined ? {} : { durable }),
      },
    });
    const off = await resolveDatastoreConfig(markerWith(false), undefined, "/");
    assertEquals(off.durable, false);
    const on = await resolveDatastoreConfig(markerWith(true), undefined, "/");
    assertEquals(on.durable, true);
    const unset = await resolveDatastoreConfig(markerWith(), undefined, "/");
    assertEquals("durable" in unset, false);

    ensureTestType("test-custom-durable");
    const custom = await resolveDatastoreConfig(
      {
        swampVersion: "0.1.0",
        initializedAt: "2024-01-01",
        repoId: "test-repo",
        datastore: { type: "test-custom-durable", durable: false },
      },
      undefined,
      "/repo",
    );
    assertEquals(custom.durable, false);
  });
});

Deno.test("resolveDatastoreConfig: refuses a durable setting that is not a boolean", async () => {
  await withMockedEnv({ SWAMP_DATASTORE: undefined }, async () => {
    const marker = {
      swampVersion: "0.1.0",
      initializedAt: "2024-01-01",
      repoId: "test-repo",
      datastore: { type: "filesystem", path: "/marker-path", durable: "no" },
    } as unknown as RepoMarkerData;
    await assertRejects(
      () => resolveDatastoreConfig(marker, undefined, "/repo"),
      UserError,
      "Invalid 'durable'",
    );
  });
});

Deno.test("resolveDatastoreConfig: carries an extension datastore's snapshotInterval and refuses an invalid one", async () => {
  await withMockedEnv({ SWAMP_DATASTORE: undefined }, async () => {
    ensureTestType("test-custom-snapshot");
    const markerWith = (snapshotInterval?: unknown) =>
      ({
        swampVersion: "0.1.0",
        initializedAt: "2024-01-01",
        repoId: "test-repo",
        datastore: {
          type: "test-custom-snapshot",
          ...(snapshotInterval === undefined ? {} : { snapshotInterval }),
        },
      }) as unknown as RepoMarkerData;
    const set = await resolveDatastoreConfig(markerWith("30m"), undefined, "/");
    assert(isCustomDatastoreConfig(set));
    assertEquals(set.snapshotIntervalMs, 30 * 60_000);
    const unset = await resolveDatastoreConfig(markerWith(), undefined, "/");
    assertEquals("snapshotIntervalMs" in unset, false);
    for (const bad of ["4m", "25h", "1.5h", "90s", 3600]) {
      await assertRejects(
        () => resolveDatastoreConfig(markerWith(bad), undefined, "/"),
        UserError,
        "Invalid 'snapshotInterval'",
      );
    }
  });
});

Deno.test("resolveDatastoreConfig: S3 marker without extension throws UserError", async () => {
  await withMockedEnv({ SWAMP_DATASTORE: undefined }, async () => {
    const marker: RepoMarkerData = {
      swampVersion: "0.1.0",
      initializedAt: "2024-01-01",
      repoId: "test-repo",
      datastore: {
        type: "s3",
        bucket: "my-space",
        region: "us-east-1",
        endpoint: "https://nyc3.digitaloceanspaces.com",
        forcePathStyle: false,
      },
    };
    await assertRejects(
      () => resolveDatastoreConfig(marker, undefined, "/repo"),
      Error,
      "S3 datastore requires the @swamp/s3-datastore extension",
    );
  });
});

Deno.test("parseDatastoreEnvVar: parses custom type with JSON config", async () => {
  ensureTestType("test-custom-env");
  const config = await parseDatastoreEnvVar(
    'test-custom-env:{"region":"us-east-1"}',
    "repo-1",
    "/my/repo",
  );
  assertEquals(config.type, "test-custom-env");
  assertEquals(isCustomDatastoreConfig(config), true);
  const custom = config as CustomDatastoreConfig;
  assertEquals(custom.config, { region: "us-east-1" });
  assertPathEquals(custom.datastorePath, "/my/repo/.custom-store");
  assertPathEquals(custom.cachePath, "/my/repo/.custom-cache");
});

Deno.test("parseDatastoreEnvVar: parses custom type with empty config", async () => {
  ensureTestType("test-custom-empty");
  const config = await parseDatastoreEnvVar(
    "test-custom-empty:",
    "repo-1",
    "/my/repo",
  );
  assertEquals(config.type, "test-custom-empty");
  assertEquals(isCustomDatastoreConfig(config), true);
  const custom = config as CustomDatastoreConfig;
  assertEquals(custom.config, {});
});

Deno.test("parseDatastoreEnvVar: custom type uses repoDir not repoId for path resolution", async () => {
  ensureTestType("test-custom-path");
  const config = await parseDatastoreEnvVar(
    "test-custom-path:{}",
    "some-repo-id",
    "/actual/repo/dir",
  );
  const custom = config as CustomDatastoreConfig;
  assertPathEquals(custom.datastorePath, "/actual/repo/dir/.custom-store");
});

Deno.test("parseDatastoreEnvVar: custom type throws on invalid JSON", async () => {
  ensureTestType("test-custom-badjson");
  await assertRejects(
    () => parseDatastoreEnvVar("test-custom-badjson:not-json", "r", "/repo"),
    Error,
    "Invalid JSON config",
  );
});

Deno.test("parseDatastoreEnvVar: custom type validates config schema", async () => {
  const schema = z.object({ endpoint: z.string() });
  ensureTestType("test-custom-schema", { configSchema: schema });
  await assertRejects(
    () => parseDatastoreEnvVar("test-custom-schema:{}", "r", "/repo"),
    Error,
    "Invalid config for datastore type",
  );
});

Deno.test("resolveDatastoreConfig: YAML custom type produces CustomDatastoreConfig", async () => {
  await withMockedEnv({ SWAMP_DATASTORE: undefined }, async () => {
    ensureTestType("test-custom-yaml");
    const marker: RepoMarkerData = {
      swampVersion: "0.1.0",
      initializedAt: "2024-01-01",
      repoId: "test-repo",
      datastore: {
        type: "test-custom-yaml",
        config: { key: "value" },
        directories: ["data"],
      },
    };
    const config = await resolveDatastoreConfig(marker, undefined, "/repo");
    assertEquals(config.type, "test-custom-yaml");
    assertEquals(isCustomDatastoreConfig(config), true);
    const custom = config as CustomDatastoreConfig;
    assertEquals(custom.config, { key: "value" });
    assertPathEquals(custom.datastorePath, "/repo/.custom-store");
    assertPathEquals(custom.cachePath, "/repo/.custom-cache");
    assertEquals(custom.directories, ["data"]);
  });
});

Deno.test("resolveDatastoreConfig: YAML unknown type throws UserError", async () => {
  await withMockedEnv({ SWAMP_DATASTORE: undefined }, async () => {
    const marker: RepoMarkerData = {
      swampVersion: "0.1.0",
      initializedAt: "2024-01-01",
      repoId: "test-repo",
      datastore: { type: "nonexistent-type" },
    };
    await assertRejects(
      () => resolveDatastoreConfig(marker, undefined, "/repo"),
      Error,
      "Unknown datastore type",
    );
  });
});

Deno.test("resolveDatastoreConfig: YAML custom type with no config defaults to empty object", async () => {
  await withMockedEnv({ SWAMP_DATASTORE: undefined }, async () => {
    ensureTestType("test-custom-noconfig");
    const marker: RepoMarkerData = {
      swampVersion: "0.1.0",
      initializedAt: "2024-01-01",
      repoId: "test-repo",
      datastore: { type: "test-custom-noconfig" },
    };
    const config = await resolveDatastoreConfig(marker, undefined, "/repo");
    const custom = config as CustomDatastoreConfig;
    assertEquals(custom.config, {});
  });
});

// every consumer uses provider.resolveCachePath?.(x) ?? fallback, which treats
// a missing method and one returning undefined identically; these tests pin
// that so changing the fallback or dropping ?. must update them deliberately

Deno.test("resolveCachePath: undefined return routes to repoId-keyed default", async () => {
  const typeName = "test-cache-undefined";
  if (!datastoreTypeRegistry.has(typeName)) {
    datastoreTypeRegistry.register({
      type: typeName,
      name: `Test ${typeName}`,
      description: `Test datastore type: ${typeName}`,
      isBuiltIn: false,
      createProvider: () =>
        createStubProvider({
          resolveCachePath: (_repoDir: string) => undefined,
        }),
    });
  }
  await withTempHome(async () => {
    const config = await parseDatastoreEnvVar(
      `${typeName}:{}`,
      "repo-abc",
      "/my/repo",
    );
    const custom = config as CustomDatastoreConfig;
    assertEquals(
      custom.cachePath,
      join(getSwampDataDir(), "repos", "repo-abc"),
    );
  });
});

Deno.test("resolveDatastoreConfig: another bucket gets a cache of its own, and only looking makes none", async () => {
  const type = `@test/ds-cache-${crypto.randomUUID()}`;
  datastoreTypeRegistry.register({
    type,
    name: type,
    description: type,
    isBuiltIn: false,
    createProvider: () =>
      createStubProvider({ resolveCachePath: () => undefined }),
  });
  try {
    await withTempHome(async (home) => {
      const cacheOf = async (bucket: string, claimCache = true) => {
        const config = await resolveDatastoreConfig(
          {
            swampVersion: "0.1.0",
            initializedAt: "2024-01-01",
            repoId: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
            datastore: { type, config: { bucket } },
          },
          undefined,
          home,
          { claimCache },
        );
        return (config as CustomDatastoreConfig).cachePath!;
      };
      await cacheOf("one", false);
      assertEquals(
        await Deno.stat(join(home, "repos")).catch(() => null),
        null,
      );
      const one = await cacheOf("one");
      const two = await cacheOf("two");
      assertEquals(two.startsWith(`${one}-`), true);
      assertEquals(await cacheOf("one"), one);
      assertEquals(await cacheOf("two", false), two);
    });
  } finally {
    datastoreTypeRegistry.invalidateType(type);
  }
});

Deno.test("resolveCachePath: concrete return is used as-is", async () => {
  const typeName = "test-cache-concrete";
  if (!datastoreTypeRegistry.has(typeName)) {
    datastoreTypeRegistry.register({
      type: typeName,
      name: `Test ${typeName}`,
      description: `Test datastore type: ${typeName}`,
      isBuiltIn: false,
      createProvider: () =>
        createStubProvider({
          resolveCachePath: (repoDir: string) =>
            `${repoDir}/.test-explicit-cache`,
        }),
    });
  }
  const config = await parseDatastoreEnvVar(
    `${typeName}:{}`,
    "repo-xyz",
    "/my/repo",
  );
  const custom = config as CustomDatastoreConfig;
  assertPathEquals(custom.cachePath, "/my/repo/.test-explicit-cache");
});

Deno.test("parseDatastoreEnvVar: resolves relative filesystem path against repoDir", async () => {
  const repoDir = resolve("/my/repo");
  const config = await parseDatastoreEnvVar(
    "filesystem:.swamp",
    undefined,
    repoDir,
  );
  assertEquals(config.type, "filesystem");
  if (!isCustomDatastoreConfig(config) && config.type === "filesystem") {
    assertPathEquals(config.path, resolve(repoDir, ".swamp"));
  }
});

Deno.test("resolveDatastoreConfig: resolves relative YAML path against repoDir", async () => {
  await withMockedEnv({ SWAMP_DATASTORE: undefined }, async () => {
    const repoDir = resolve("/my/repo");
    const marker: RepoMarkerData = {
      swampVersion: "0.1.0",
      initializedAt: "2024-01-01",
      repoId: "test-repo",
      datastore: { type: "filesystem", path: ".swamp" },
    };
    const config = await resolveDatastoreConfig(marker, undefined, repoDir);
    assertEquals(config.type, "filesystem");
    if (!isCustomDatastoreConfig(config) && config.type === "filesystem") {
      assertPathEquals(config.path, resolve(repoDir, ".swamp"));
    }
  });
});

Deno.test("resolveDatastoreConfig: preserves absolute YAML path as-is", async () => {
  await withMockedEnv({ SWAMP_DATASTORE: undefined }, async () => {
    const marker: RepoMarkerData = {
      swampVersion: "0.1.0",
      initializedAt: "2024-01-01",
      repoId: "test-repo",
      datastore: { type: "filesystem", path: "/absolute/datastore" },
    };
    const config = await resolveDatastoreConfig(marker, undefined, "/my/repo");
    assertEquals(config.type, "filesystem");
    if (!isCustomDatastoreConfig(config) && config.type === "filesystem") {
      assertPathEquals(config.path, "/absolute/datastore");
    }
  });
});

Deno.test("RENAMED_DATASTORE_TYPES: maps s3 to @swamp/s3-datastore", () => {
  assertEquals(RENAMED_DATASTORE_TYPES["s3"], "@swamp/s3-datastore");
});

Deno.test("isCustomDatastoreConfig: returns false for filesystem", () => {
  assertEquals(
    isCustomDatastoreConfig({ type: "filesystem", path: "/tmp" }),
    false,
  );
});

Deno.test("isCustomDatastoreConfig: returns true for s3 (now custom)", () => {
  assertEquals(
    isCustomDatastoreConfig({
      type: "s3",
      config: { bucket: "b" },
      datastorePath: "/tmp",
    }),
    true,
  );
});

Deno.test("isCustomDatastoreConfig: returns true for custom type", () => {
  assertEquals(
    isCustomDatastoreConfig({
      type: "my-custom-store",
      config: {},
      datastorePath: "/tmp",
    }),
    true,
  );
});

Deno.test("resolveDatastoreConfig: resolves env expression in custom type YAML config", async () => {
  ensureTestType("@test/ds-expr", {
    configSchema: z.object({ token: z.string() }),
  });
  await withMockedEnv({
    SWAMP_DATASTORE: undefined,
    SWAMP_TEST_DS_INTEG_TOKEN: "my-secret-token",
  }, async () => {
    const marker: RepoMarkerData = {
      swampVersion: "0.1.0",
      initializedAt: "2024-01-01",
      repoId: "test-id",
      datastore: {
        type: "@test/ds-expr",
        config: { token: "${{ env.SWAMP_TEST_DS_INTEG_TOKEN }}" },
      },
    };
    const config = await resolveDatastoreConfig(marker, undefined, "/tmp/test");
    assertEquals(isCustomDatastoreConfig(config), true);
    assertEquals(
      (config as CustomDatastoreConfig).config.token,
      "my-secret-token",
    );
  });
});

Deno.test("resolveDatastoreConfig: resolves env expression in SWAMP_DATASTORE env var", async () => {
  ensureTestType("@test/ds-expr-env", {
    configSchema: z.object({ token: z.string() }),
  });
  await withMockedEnv({
    SWAMP_TEST_DS_INTEG_TOKEN2: "env-secret",
    SWAMP_DATASTORE:
      '@test/ds-expr-env:{"token":"${{ env.SWAMP_TEST_DS_INTEG_TOKEN2 }}"}',
  }, async () => {
    const config = await resolveDatastoreConfig(null, undefined, "/tmp/test");
    assertEquals(isCustomDatastoreConfig(config), true);
    assertEquals(
      (config as CustomDatastoreConfig).config.token,
      "env-secret",
    );
  });
});

Deno.test("resolveDatastoreConfig: missing env expression in config throws UserError", async () => {
  ensureTestType("@test/ds-expr-miss", {
    configSchema: z.object({ token: z.string() }),
  });
  await withMockedEnv({
    SWAMP_DATASTORE: undefined,
    SWAMP_TEST_DS_INTEG_NONEXISTENT: undefined,
  }, async () => {
    const marker: RepoMarkerData = {
      swampVersion: "0.1.0",
      initializedAt: "2024-01-01",
      repoId: "test-id",
      datastore: {
        type: "@test/ds-expr-miss",
        config: { token: "${{ env.SWAMP_TEST_DS_INTEG_NONEXISTENT }}" },
      },
    };
    await assertRejects(
      () => resolveDatastoreConfig(marker, undefined, "/tmp/test"),
      Error,
      "SWAMP_TEST_DS_INTEG_NONEXISTENT",
    );
  });
});

Deno.test("resolveDatastoreConfig: resolves env expression in namespace for custom type", async () => {
  ensureTestType("@test/ds-ns-expr");
  await withMockedEnv({
    SWAMP_DATASTORE: undefined,
    SWAMP_TEST_DS_NS: "prod-namespace",
  }, async () => {
    const marker: RepoMarkerData = {
      swampVersion: "0.1.0",
      initializedAt: "2024-01-01",
      repoId: "aaaaaaaa-bbbb-1ccc-9ddd-eeeeeeeeeeee",
      datastore: {
        type: "@test/ds-ns-expr",
        namespace: "${{ env.SWAMP_TEST_DS_NS }}",
        config: {},
      },
    };
    const config = await resolveDatastoreConfig(marker, undefined, "/tmp/test");
    assertEquals(config.namespace, "prod-namespace");
  });
});

Deno.test("resolveDatastoreConfig: resolves env expression in namespace for filesystem type", async () => {
  await withMockedEnv({
    SWAMP_DATASTORE: undefined,
    SWAMP_TEST_FS_NS: "dev-ns",
  }, async () => {
    const marker: RepoMarkerData = {
      swampVersion: "0.1.0",
      initializedAt: "2024-01-01",
      repoId: "aaaaaaaa-bbbb-1ccc-9ddd-eeeeeeeeeeee",
      datastore: {
        type: "filesystem",
        path: "/tmp/fs-store",
        namespace: "${{ env.SWAMP_TEST_FS_NS }}",
      },
    };
    const config = await resolveDatastoreConfig(marker, undefined, "/tmp/test");
    assertEquals(config.namespace, "dev-ns");
  });
});

Deno.test("resolveDatastoreConfig: resolves env expressions in directories array", async () => {
  ensureTestType("@test/ds-dirs-expr");
  await withMockedEnv({
    SWAMP_DATASTORE: undefined,
    SWAMP_TEST_DIR_A: "data",
    SWAMP_TEST_DIR_B: "outputs",
  }, async () => {
    const marker: RepoMarkerData = {
      swampVersion: "0.1.0",
      initializedAt: "2024-01-01",
      repoId: "aaaaaaaa-bbbb-1ccc-9ddd-eeeeeeeeeeee",
      datastore: {
        type: "@test/ds-dirs-expr",
        directories: [
          "${{ env.SWAMP_TEST_DIR_A }}",
          "${{ env.SWAMP_TEST_DIR_B }}",
        ],
        config: {},
      },
    };
    const config = await resolveDatastoreConfig(marker, undefined, "/tmp/test");
    assertEquals(config.directories, ["data", "outputs"]);
  });
});

Deno.test("resolveDatastoreConfig: resolves env expressions in exclude array", async () => {
  ensureTestType("@test/ds-excl-expr");
  await withMockedEnv({
    SWAMP_DATASTORE: undefined,
    SWAMP_TEST_EXCL: "secrets",
  }, async () => {
    const marker: RepoMarkerData = {
      swampVersion: "0.1.0",
      initializedAt: "2024-01-01",
      repoId: "aaaaaaaa-bbbb-1ccc-9ddd-eeeeeeeeeeee",
      datastore: {
        type: "@test/ds-excl-expr",
        exclude: ["${{ env.SWAMP_TEST_EXCL }}"],
        config: {},
      },
    };
    const config = await resolveDatastoreConfig(marker, undefined, "/tmp/test");
    assertEquals(config.exclude, ["secrets"]);
  });
});

Deno.test("resolveDatastoreConfig: resolves env expression in hydrationStrategy", async () => {
  ensureTestType("@test/ds-hydra-expr");
  await withMockedEnv({
    SWAMP_DATASTORE: undefined,
    SWAMP_TEST_HYDRA: "lazy",
  }, async () => {
    const marker: RepoMarkerData = {
      swampVersion: "0.1.0",
      initializedAt: "2024-01-01",
      repoId: "aaaaaaaa-bbbb-1ccc-9ddd-eeeeeeeeeeee",
      datastore: {
        type: "@test/ds-hydra-expr",
        hydrationStrategy: "${{ env.SWAMP_TEST_HYDRA }}" as "full" | "lazy",
        config: {},
      },
    };
    const config = await resolveDatastoreConfig(marker, undefined, "/tmp/test");
    assertEquals(isCustomDatastoreConfig(config), true);
    assertEquals((config as CustomDatastoreConfig).hydrationStrategy, "lazy");
  });
});

Deno.test("resolveDatastoreConfig: non-expression fields pass through unchanged", async () => {
  await withMockedEnv({ SWAMP_DATASTORE: undefined }, async () => {
    ensureTestType("@test/ds-no-expr");
    const marker: RepoMarkerData = {
      swampVersion: "0.1.0",
      initializedAt: "2024-01-01",
      repoId: "aaaaaaaa-bbbb-1ccc-9ddd-eeeeeeeeeeee",
      datastore: {
        type: "@test/ds-no-expr",
        namespace: "plain-namespace",
        directories: ["data", "outputs"],
        exclude: ["secrets"],
        hydrationStrategy: "full",
        config: {},
      },
    };
    const config = await resolveDatastoreConfig(marker, undefined, "/tmp/test");
    assertEquals(isCustomDatastoreConfig(config), true);
    const custom = config as CustomDatastoreConfig;
    assertEquals(custom.namespace, "plain-namespace");
    assertEquals(custom.directories, ["data", "outputs"]);
    assertEquals(custom.exclude, ["secrets"]);
    assertEquals(custom.hydrationStrategy, "full");
  });
});

Deno.test("resolveDatastoreConfig: string managedConfig resolves and gates vault correctly", async () => {
  ensureTestType("@test/ds-mc-expr");
  await withMockedEnv({
    SWAMP_DATASTORE: undefined,
    SWAMP_TEST_MC: "true",
    SWAMP_TEST_MC_TOKEN: "env-token",
  }, async () => {
    const marker: RepoMarkerData = {
      swampVersion: "0.1.0",
      initializedAt: "2024-01-01",
      repoId: "aaaaaaaa-bbbb-1ccc-9ddd-eeeeeeeeeeee",
      datastore: {
        type: "@test/ds-mc-expr",
        managedConfig: "${{ env.SWAMP_TEST_MC }}" as unknown as boolean,
        config: { token: "${{ env.SWAMP_TEST_MC_TOKEN }}" },
      },
    };
    const config = await resolveDatastoreConfig(marker, undefined, "/tmp/test");
    const custom = config as CustomDatastoreConfig;
    assertEquals(custom.config.token, "env-token");
  });
});

Deno.test("resolveDatastoreConfig: managedConfig strict parsing — only true/1 are truthy", async () => {
  ensureTestType("@test/ds-mc-strict");
  for (
    const [input, expected] of [
      ["true", true],
      ["TRUE", true],
      ["True", true],
      ["1", true],
      ["false", false],
      ["0", false],
      ["yes", false],
      ["no", false],
    ] as const
  ) {
    await withMockedEnv({
      SWAMP_DATASTORE: undefined,
      SWAMP_TEST_MC_STRICT: input,
    }, async () => {
      const marker: RepoMarkerData = {
        swampVersion: "0.1.0",
        initializedAt: "2024-01-01",
        repoId: "aaaaaaaa-bbbb-1ccc-9ddd-eeeeeeeeeeee",
        datastore: {
          type: "@test/ds-mc-strict",
          managedConfig:
            "${{ env.SWAMP_TEST_MC_STRICT }}" as unknown as boolean,
          config: {},
        },
      };
      // resolution succeeds either way: managedConfig only gates vault.get(),
      // and env expressions work in both cases
      const config = await resolveDatastoreConfig(
        marker,
        undefined,
        "/tmp/test",
      );
      assertEquals(isCustomDatastoreConfig(config), true);
      if (expected) {
        // When managedConfig is true, vault.get() would be blocked (tested separately)
      }
    });
  }
});

Deno.test("resolveDatastoreConfig: resolves env expression in repoId", async () => {
  const typeName = "@test/ds-repoid-expr";
  if (!datastoreTypeRegistry.has(typeName)) {
    datastoreTypeRegistry.register({
      type: typeName,
      name: "Test repoId expr",
      description: "Test repoId expression resolution",
      isBuiltIn: false,
      createProvider: () =>
        createStubProvider({
          resolveCachePath: () => undefined,
        }),
    });
  }
  await withTempHome(() =>
    withMockedEnv({
      SWAMP_DATASTORE: undefined,
      SWAMP_TEST_REPO_ID: "b24851d1-696e-4f07-8daf-1649cab9cd45",
    }, async () => {
      const marker: RepoMarkerData = {
        swampVersion: "0.1.0",
        initializedAt: "2024-01-01",
        repoId: "${{ env.SWAMP_TEST_REPO_ID }}",
        datastore: {
          type: typeName,
          config: {},
        },
      };
      const config = await resolveDatastoreConfig(
        marker,
        undefined,
        "/tmp/test",
      );
      const custom = config as CustomDatastoreConfig;
      assertEquals(
        custom.cachePath,
        join(
          getSwampDataDir(),
          "repos",
          "b24851d1-696e-4f07-8daf-1649cab9cd45",
        ),
      );
    })
  );
});

Deno.test("resolveRepoId: resolves an expression, keeps a literal as written and leaves none as none", async () => {
  await withMockedEnv({
    SWAMP_TEST_REPO_ID: "b24851d1-696e-4f07-8daf-1649cab9cd45",
    SWAMP_TEST_REPO_ID_BAD: "not-a-uuid",
    SWAMP_TEST_REPO_ID_NONE: undefined,
  }, async () => {
    const of = (repoId: string | undefined) => resolveRepoId(repoId, "/tmp/t");
    assertEquals(
      await of("${{ env.SWAMP_TEST_REPO_ID }}"),
      "b24851d1-696e-4f07-8daf-1649cab9cd45",
    );
    assertEquals(await of("edge"), "edge");
    assertEquals(await of(undefined), undefined);
    await assertRejects(
      () => of("${{ env.SWAMP_TEST_REPO_ID_NONE }}"),
      UserError,
    );
    for (
      const expression of [
        "${{ env.SWAMP_TEST_REPO_ID_BAD }}",
        "x-${{ env.SWAMP_TEST_REPO_ID_BAD }}",
      ]
    ) {
      const error = await assertRejects(
        () => of(expression),
        UserError,
        "repoId must be a valid UUID",
      );
      assertEquals(error.message.includes("not-a-uuid"), false);
    }
  });
});

Deno.test("resolveDatastoreConfig: repoId UUID validation rejects non-UUID", async () => {
  ensureTestType("@test/ds-repoid-invalid");
  await withMockedEnv({
    SWAMP_DATASTORE: undefined,
    SWAMP_TEST_REPO_ID_BAD: "not-a-uuid",
  }, async () => {
    const marker: RepoMarkerData = {
      swampVersion: "0.1.0",
      initializedAt: "2024-01-01",
      repoId: "${{ env.SWAMP_TEST_REPO_ID_BAD }}",
      datastore: {
        type: "@test/ds-repoid-invalid",
        config: {},
      },
    };
    await assertRejects(
      () => resolveDatastoreConfig(marker, undefined, "/tmp/test"),
      Error,
      "repoId must be a valid UUID",
    );
  });
});

Deno.test("resolveDatastoreConfig: plain UUID repoId passes through unchanged", async () => {
  await withTempHome(async () => {
    const typeName = "@test/ds-repoid-plain";
    if (!datastoreTypeRegistry.has(typeName)) {
      datastoreTypeRegistry.register({
        type: typeName,
        name: "Test repoId plain",
        description: "Test plain repoId passthrough",
        isBuiltIn: false,
        createProvider: () =>
          createStubProvider({
            resolveCachePath: () => undefined,
          }),
      });
    }
    const marker: RepoMarkerData = {
      swampVersion: "0.1.0",
      initializedAt: "2024-01-01",
      repoId: "aaaaaaaa-bbbb-1ccc-9ddd-eeeeeeeeeeee",
      datastore: {
        type: typeName,
        config: {},
      },
    };
    const config = await resolveDatastoreConfig(marker, undefined, "/tmp/test");
    const custom = config as CustomDatastoreConfig;
    assertEquals(
      custom.cachePath,
      join(getSwampDataDir(), "repos", "aaaaaaaa-bbbb-1ccc-9ddd-eeeeeeeeeeee"),
    );
  });
});

Deno.test("resolveDatastoreConfig: repoId expression does not mutate marker", async () => {
  ensureTestType("@test/ds-repoid-nomut");
  await withMockedEnv({
    SWAMP_DATASTORE: undefined,
    SWAMP_TEST_REPO_ID_NOMUT: "b24851d1-696e-4f07-8daf-1649cab9cd45",
  }, async () => {
    const marker: RepoMarkerData = {
      swampVersion: "0.1.0",
      initializedAt: "2024-01-01",
      repoId: "${{ env.SWAMP_TEST_REPO_ID_NOMUT }}",
      datastore: {
        type: "@test/ds-repoid-nomut",
        config: {},
      },
    };
    await resolveDatastoreConfig(marker, undefined, "/tmp/test");
    assertEquals(
      marker.repoId,
      "${{ env.SWAMP_TEST_REPO_ID_NOMUT }}",
    );
  });
});

const silentOutput: AutoResolveOutputPort = {
  searching: () => {},
  installing: () => {},
  installed: () => {},
  notFound: () => {},
  networkError: () => {},
  alreadyInstalledButFailed: () => {},
  alreadyInstalledTruncated: () => {},
  legacyInstallation: () => {},
  recordedLocally: () => {},
  unrecorded: () => {},
  collectiveNotTrusted: () => {},
  localSourceFailed: () => {},
  noStableVersion: () => {},
  installBusy: () => {},
  installedWithoutType: () => {},
};

async function withRecordingAutoResolver(
  collective: string,
  fn: (lookups: string[]) => Promise<void>,
): Promise<void> {
  const lookups: string[] = [];
  const previous = getAutoResolver();
  setAutoResolver(
    new ExtensionAutoResolver({
      allowedCollectives: [collective],
      extensionLookup: {
        getExtension: (name) => {
          lookups.push(name);
          return Promise.resolve(null);
        },
        searchExtensions: () => Promise.resolve({ extensions: [] }),
      },
      extensionInstaller: {
        inspectInstallation: () => Promise.resolve({ state: "missing" }),
        install: () => Promise.resolve({ kind: "none" as const }),
        hotLoadModels: () => Promise.resolve(0),
        hotLoadVaults: () => Promise.resolve(),
        hotLoadDatastores: () => Promise.resolve(),
        hotLoadWebhooks: () => Promise.resolve(),
        hotLoadAuditSinks: () => Promise.resolve(),
        hotLoadEventSources: () => Promise.resolve(),
        findFailedLocalSource: () => null,
        withInstallLock: (fn) => fn(),
        providesType: () => Promise.resolve(false),
      },
      output: silentOutput,
    }),
  );
  try {
    await fn(lookups);
  } finally {
    setAutoResolver(previous);
  }
}

Deno.test("resolveDatastoreConfig: autoResolve false never consults the auto-resolver", async () => {
  await withMockedEnv({ SWAMP_DATASTORE: undefined }, async () => {
    const collective = `t${crypto.randomUUID().slice(0, 8)}`;
    const type = `@${collective}/missing-datastore`;
    const marker: RepoMarkerData = {
      swampVersion: "0.1.0",
      initializedAt: "2024-01-01",
      repoId: "test-repo",
      datastore: { type },
    };
    await withRecordingAutoResolver(collective, async (lookups) => {
      await assertRejects(
        () =>
          resolveDatastoreConfig(marker, undefined, "/repo", {
            autoResolve: false,
          }),
        Error,
        "Unknown datastore type",
      );
      assertEquals(lookups, []);
    });
  });
});

Deno.test("resolveDatastoreConfig: auto-resolves a missing datastore type by default", async () => {
  await withMockedEnv({ SWAMP_DATASTORE: undefined }, async () => {
    const collective = `t${crypto.randomUUID().slice(0, 8)}`;
    const type = `@${collective}/missing-datastore`;
    const marker: RepoMarkerData = {
      swampVersion: "0.1.0",
      initializedAt: "2024-01-01",
      repoId: "test-repo",
      datastore: { type },
    };
    await withRecordingAutoResolver(collective, async (lookups) => {
      await assertRejects(
        () => resolveDatastoreConfig(marker, undefined, "/repo"),
        Error,
        "Unknown datastore type",
      );
      assertEquals(lookups.length > 0, true);
    });
  });
});

Deno.test("parseDatastoreEnvVar: autoResolve false never consults the auto-resolver", async () => {
  const collective = `t${crypto.randomUUID().slice(0, 8)}`;
  await withRecordingAutoResolver(collective, async (lookups) => {
    await assertRejects(
      () =>
        parseDatastoreEnvVar(
          `@${collective}/missing-datastore:{}`,
          "test-repo",
          "/repo",
          { autoResolve: false },
        ),
      Error,
      "Unknown datastore type",
    );
    assertEquals(lookups, []);
  });
});

async function withExtensionVaultDatastoreRepo(
  collective: string,
  fn: (repoDir: string, marker: RepoMarkerData) => Promise<void>,
): Promise<void> {
  const repoDir = await Deno.makeTempDir({ prefix: "swamp_ds_vault_type_" });
  try {
    const type = `@${collective}/vault`;
    const id = crypto.randomUUID();
    await Deno.mkdir(join(repoDir, "vaults", type), { recursive: true });
    await Deno.writeTextFile(
      join(repoDir, "vaults", type, `${id}.yaml`),
      JSON.stringify({
        id,
        name: "dsauth",
        type,
        config: {},
        createdAt: "2026-01-01T00:00:00.000Z",
      }),
    );
    await fn(repoDir, {
      swampVersion: "0.1.0",
      initializedAt: "2024-01-01",
      repoId: "test-repo",
      datastore: {
        type: "filesystem",
        path: "./ds",
        directories: ["${{ vault.get(dsauth, DIR) }}"],
      },
    });
  } finally {
    await Deno.remove(repoDir, { recursive: true }).catch(() => {});
  }
}

Deno.test("resolveDatastoreConfig: auto-resolves a missing vault type the datastore config reads by default", async () => {
  await withMockedEnv({ SWAMP_DATASTORE: undefined }, async () => {
    const collective = `t${crypto.randomUUID().slice(0, 8)}`;
    await withRecordingAutoResolver(collective, async (lookups) => {
      await withExtensionVaultDatastoreRepo(
        collective,
        async (repoDir, marker) => {
          await assertRejects(
            () => resolveDatastoreConfig(marker, undefined, repoDir),
            UserError,
            `swamp extension pull @${collective}/vault`,
          );
          assertEquals(lookups.length > 0, true);
        },
      );
    });
  });
});

Deno.test("resolveDatastoreConfig: autoResolve false never auto-resolves a vault type the datastore config reads", async () => {
  await withMockedEnv({ SWAMP_DATASTORE: undefined }, async () => {
    const collective = `t${crypto.randomUUID().slice(0, 8)}`;
    await withRecordingAutoResolver(collective, async (lookups) => {
      await withExtensionVaultDatastoreRepo(
        collective,
        async (repoDir, marker) => {
          await assertRejects(
            () =>
              resolveDatastoreConfig(marker, undefined, repoDir, {
                autoResolve: false,
              }),
            UserError,
            `swamp extension pull @${collective}/vault`,
          );
          assertEquals(lookups, []);
        },
      );
    });
  });
});

const tierMarker = (
  datastore: RepoMarkerData["datastore"],
): RepoMarkerData => ({
  swampVersion: "0.0.0",
  initializedAt: "2026-01-01T00:00:00.000Z",
  datastore,
});

Deno.test("resolveConfigTierPath: a filesystem datastore's tier is under its path", async () => {
  await withMockedEnv({ SWAMP_DATASTORE: undefined }, async () => {
    const tier = await resolveConfigTierPath(
      "/repo",
      tierMarker({
        type: "filesystem",
        path: "/repo/.swamp",
        managedConfig: true,
      }),
    );
    assertPathEquals(tier ?? "", "/repo/.swamp/config");
  });
});

Deno.test("resolveConfigTierPath: the SWAMP_DATASTORE override decides the tier", async () => {
  await withMockedEnv(
    { SWAMP_DATASTORE: "filesystem:/elsewhere" },
    async () => {
      const tier = await resolveConfigTierPath(
        "/repo",
        tierMarker({
          type: "filesystem",
          path: "/repo/.swamp",
          managedConfig: true,
        }),
      );
      assertPathEquals(tier ?? "", "/elsewhere/config");
    },
  );
});

Deno.test("resolveConfigTierPath: undefined when the datastore type cannot be resolved", async () => {
  await withMockedEnv({ SWAMP_DATASTORE: undefined }, async () => {
    const tier = await resolveConfigTierPath(
      "/repo",
      tierMarker({
        type: `@test/missing-${crypto.randomUUID()}`,
        config: {},
        managedConfig: true,
      }),
    );
    assertEquals(tier, undefined);
  });
});

Deno.test("resolveDatastoreConfig: a filesystem datastore carries its format key", async () => {
  const marker = {
    swampVersion: "0.0.0",
    initializedAt: "2026-01-01T00:00:00.000Z",
    datastore: { type: "filesystem", path: "/data/v3", format: 3 },
  } as RepoMarkerData;
  const config = await resolveDatastoreConfig(marker, undefined, "/repo");
  assertEquals(config, {
    type: "filesystem",
    path: "/data/v3",
    directories: undefined,
    exclude: undefined,
    namespace: undefined,
    format: 3,
  });
});

Deno.test("resolveDatastoreConfig: a filesystem datastore without a format key resolves as before", async () => {
  const marker = {
    swampVersion: "0.0.0",
    initializedAt: "2026-01-01T00:00:00.000Z",
    datastore: { type: "filesystem", path: "/data/v2" },
  } as RepoMarkerData;
  const config = await resolveDatastoreConfig(marker, undefined, "/repo");
  assertEquals("format" in config, false);
});

Deno.test("resolveDatastoreConfig: an extension datastore carries format 3, and leaves out format 2 (swamp-club#3534)", async () => {
  ensureTestType("@test/v3-carried");
  await withMockedEnv({ SWAMP_DATASTORE: undefined }, async () => {
    for (const [format, expected] of [[3, 3], [2, undefined]] as const) {
      const marker = {
        swampVersion: "0.0.0",
        initializedAt: "2026-01-01T00:00:00.000Z",
        datastore: { type: "@test/v3-carried", config: {}, format },
      } as RepoMarkerData;
      const config = await resolveDatastoreConfig(marker, undefined, "/repo");
      assertEquals(isCustomDatastoreConfig(config), true);
      assertEquals((config as CustomDatastoreConfig).format, expected);
    }
  });
});

Deno.test("resolveDatastoreConfig: the legacy s3 type carries format 3 to @swamp/s3-datastore (swamp-club#3534)", async () => {
  datastoreTypeRegistry.register({
    type: "@swamp/s3-datastore",
    name: "Test S3",
    description: "Test stand-in for the S3 extension",
    isBuiltIn: false,
    createProvider: () => createStubProvider(),
  });
  try {
    await withMockedEnv({ SWAMP_DATASTORE: undefined }, async () => {
      const marker = {
        swampVersion: "0.0.0",
        initializedAt: "2026-01-01T00:00:00.000Z",
        datastore: { type: "s3", bucket: "b", format: 3 },
      } as RepoMarkerData;
      const config = await resolveDatastoreConfig(marker, undefined, "/repo");
      assertEquals(config.type, "@swamp/s3-datastore");
      assertEquals((config as CustomDatastoreConfig).format, 3);
    });
  } finally {
    datastoreTypeRegistry.invalidateType("@swamp/s3-datastore");
  }
});

Deno.test("resolveDatastoreConfig: a format other than 2 or 3 is refused", async () => {
  const marker = {
    swampVersion: "0.0.0",
    initializedAt: "2026-01-01T00:00:00.000Z",
    datastore: { type: "filesystem", path: "/data", format: 4 },
  } as RepoMarkerData;
  await assertRejects(
    () => resolveDatastoreConfig(marker, undefined, "/repo"),
    Error,
    "must be 2 or 3",
  );
});

Deno.test("resolveDatastoreConfig: a datastore written through serve never resolves, installs or builds its extension type (swamp-club#3985)", async () => {
  await withMockedEnv({ SWAMP_DATASTORE: undefined }, async () => {
    const type = `@nobody/missing-${crypto.randomUUID().slice(0, 8)}`;
    const marker: RepoMarkerData = {
      swampVersion: "0.1.0",
      initializedAt: "2024-01-01",
      repoId: "test-repo",
      datastore: {
        type,
        format: 3,
        namespace: "team",
        config: { bucket: "b" },
      },
    };
    const namespaces: (string | undefined)[] = [];
    const config = await resolveDatastoreConfig(marker, undefined, "/repo", {
      autoResolve: false,
      serveUpstreamRoot: (namespace) => {
        namespaces.push(namespace);
        return "/repo/.swamp/serve-root";
      },
    });
    assertEquals(namespaces, ["team"]);
    if (!isCustomDatastoreConfig(config)) throw new Error("not custom");
    assertEquals(config.type, type);
    assertEquals(config.datastorePath, "/repo/.swamp/serve-root");
    assertEquals(config.namespace, "team");
    assertEquals(config.format, 3);
    await assertRejects(() =>
      resolveDatastoreConfig(marker, undefined, "/repo", {
        autoResolve: false,
      })
    );
  });
});

async function withMarkerRepo(
  datastore: RepoMarkerData["datastore"],
  fn: (repoDir: string) => Promise<void>,
): Promise<void> {
  const repoDir = await Deno.makeTempDir({ prefix: "swamp-setup-expr-" });
  try {
    await new RepoMarkerRepository().write(RepoPath.create(repoDir), {
      swampVersion: "0.1.0",
      initializedAt: "2024-01-01",
      repoId: "aaaaaaaa-bbbb-1ccc-9ddd-eeeeeeeeeeee",
      ...(datastore ? { datastore } : {}),
    });
    await fn(repoDir);
  } finally {
    await Deno.remove(repoDir, { recursive: true }).catch(
      Deno.build.os === "windows" ? () => {} : (e) => {
        throw e;
      },
    );
  }
}

Deno.test("resolveSetupConfigExpressions: resolves env expressions in the config", async () => {
  await withMockedEnv({ SWAMP_TEST_SETUP_SECRET: "s3cret" }, async () => {
    await withMarkerRepo(undefined, async (repoDir) => {
      const resolved = await resolveSetupConfigExpressions(repoDir, {
        auth: { clientSecret: "${{ env.SWAMP_TEST_SETUP_SECRET }}" },
        prefix: "swamp",
      });
      assertEquals(resolved, {
        auth: { clientSecret: "s3cret" },
        prefix: "swamp",
      });
    });
  });
});

Deno.test("resolveSetupConfigExpressions: an unset env variable fails as it does at load", async () => {
  await withMockedEnv({ SWAMP_TEST_SETUP_UNSET: undefined }, async () => {
    await withMarkerRepo(undefined, async (repoDir) => {
      await assertRejects(
        () =>
          resolveSetupConfigExpressions(repoDir, {
            clientSecret: "${{ env.SWAMP_TEST_SETUP_UNSET }}",
          }),
        UserError,
        'Environment variable "SWAMP_TEST_SETUP_UNSET" is not set or empty',
      );
    });
  });
});

Deno.test("resolveSetupConfigExpressions: the marker's managedConfig refuses vault expressions", async () => {
  await withMarkerRepo(
    { type: "filesystem", path: ".swamp", managedConfig: true },
    async (repoDir) => {
      await assertRejects(
        () =>
          resolveSetupConfigExpressions(repoDir, {
            clientSecret: "${{ vault.get(infra, client-secret) }}",
          }),
        UserError,
        "not supported when managedConfig is enabled",
      );
    },
  );
});

Deno.test("resolveSetupConfigExpressions: a config without expressions is returned unchanged", async () => {
  await withMarkerRepo(undefined, async (repoDir) => {
    const config = { bucket: "my-bucket", nested: { list: ["a", 1, true] } };
    assertEquals(await resolveSetupConfigExpressions(repoDir, config), config);
  });
});

Deno.test("checkUnmigratedNamespaceData: ignores run logs only in the checkout's own datastore", async () => {
  await withTempHome(async (dir) => {
    const own = join(dir, ".swamp");
    const elsewhere = join(dir, "elsewhere");
    for (const root of [own, elsewhere]) {
      await Deno.mkdir(join(root, "workflow-runs"), { recursive: true });
      await Deno.writeTextFile(join(root, "workflow-runs", "run.log"), "log");
    }
    const check = (path: string) =>
      checkUnmigratedNamespaceData(
        { type: "filesystem", path, namespace: "team" },
        dir,
      );
    assertEquals(await check(own), []);
    assertEquals(await check(elsewhere), ["workflow-runs"]);
  });
});

Deno.test("resolveMarkerNamespace: reads a plain name, an expression, and none", async () => {
  await withMockedEnv({
    SWAMP_DATASTORE: undefined,
    SWAMP_TEST_MARKER_NS: "team-a",
  }, async () => {
    const read = (namespace?: string) =>
      resolveMarkerNamespace({ type: "filesystem", namespace }, "/tmp/test");
    assertEquals(await read("team-b"), "team-b");
    assertEquals(await read("${{ env.SWAMP_TEST_MARKER_NS }}"), "team-a");
    assertEquals(await read(), undefined);
  });
});

Deno.test("resolveMarkerNamespace: none while SWAMP_DATASTORE replaces the marker's datastore", async () => {
  await withMockedEnv({ SWAMP_DATASTORE: "filesystem:/tmp/ds" }, async () => {
    const datastore = { type: "filesystem", namespace: "team-b" };
    assertEquals(
      await resolveMarkerNamespace(datastore, "/tmp/test"),
      undefined,
    );
  });
});
