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
  assertStringIncludes,
} from "@std/assert";
import { join } from "@std/path";
import { initializeLogging } from "../infrastructure/logging/logger.ts";
import type {
  DatastoreSyncOptions,
  DatastoreSyncService,
  SyncCapabilities,
} from "../domain/datastore/datastore_sync_service.ts";
import type { ControlPlaneStore } from "../domain/datastore/control_plane_store.ts";
import type { CustomDatastoreConfig } from "../domain/datastore/datastore_config.ts";
import type { DatastoreProvider } from "../domain/datastore/datastore_provider.ts";
import { datastoreTypeRegistry } from "../domain/datastore/datastore_type_registry.ts";
import { UserError } from "../domain/errors.ts";
import {
  ControlPlaneVaultProvider,
  TOKEN_SECRETS_VAULT_NAME,
} from "../domain/vaults/control_plane_vault_provider.ts";
import {
  ROOT_IMPORT_SENTINEL,
  RootTokenSecretsConflictError,
} from "../infrastructure/persistence/root_control_plane_import.ts";
import { classifyTokenKeyRecord } from "../domain/vaults/token_secrets_key.ts";
import { VaultConfig } from "../domain/vaults/vault_config.ts";
import { VaultService } from "../domain/vaults/vault_service.ts";
import { swampPath } from "../infrastructure/persistence/paths.ts";
import { YamlVaultConfigRepository } from "../infrastructure/persistence/yaml_vault_config_repository.ts";
import { initializeControlPlaneVaultForCli } from "./control_plane_vault.ts";

await initializeLogging({});

async function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await Deno.makeTempDir({ prefix: "swamp-control-plane-test-" });
  try {
    await fn(dir);
  } finally {
    if (Deno.build.os === "windows") {
      // Best-effort: EBUSY can fire when V8 hasn't GC'd native
      // handles yet. Temp dir is ephemeral, OS reclaims.
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(dir, { recursive: true });
    }
  }
}

function createMockStore(): ControlPlaneStore {
  const data = new Map<string, Uint8Array>();
  return {
    put(key: string, value: Uint8Array): Promise<void> {
      data.set(key, new Uint8Array(value));
      return Promise.resolve();
    },
    putIfAbsent(key: string, value: Uint8Array): Promise<boolean> {
      if (data.has(key)) return Promise.resolve(false);
      data.set(key, new Uint8Array(value));
      return Promise.resolve(true);
    },
    get(key: string): Promise<Uint8Array | null> {
      return Promise.resolve(data.get(key) ?? null);
    },
    delete(key: string): Promise<void> {
      data.delete(key);
      return Promise.resolve();
    },
    list(prefix: string): Promise<string[]> {
      return Promise.resolve(
        [...data.keys()].filter((k) => k.startsWith(prefix)),
      );
    },
  };
}

/** a type not in the registry, so no datastore root is opened */
function namespacedConfig(
  type = "unregistered-test-datastore",
): CustomDatastoreConfig {
  return {
    type,
    config: {},
    datastorePath: "/tmp/test-repo/datastore",
    cachePath: "/tmp/test-repo/cache",
    namespace: "my-namespace",
  };
}

/** the store a never-bound sync service of this type reads as the root */
function registerRootType(
  root: ControlPlaneStore,
  onOpen: () => void = () => {},
): string {
  const type = `root-import-test-${crypto.randomUUID()}`;
  const provider = {
    createSyncService: () => {
      onOpen();
      return { controlPlaneStore: () => root };
    },
  } as unknown as DatastoreProvider;
  datastoreTypeRegistry.register({
    type,
    name: type,
    description: type,
    isBuiltIn: false,
    createProvider: () => provider,
  });
  return type;
}

async function rootWithSecret(name: string, value: string) {
  const root = createMockStore();
  const vault = new ControlPlaneVaultProvider(root);
  await vault.initialize();
  await vault.put(name, value);
  return root;
}

function createFailingStore(): ControlPlaneStore {
  const fail = () => Promise.reject(new Error("S3 headBucket failed HTTP 403"));
  return { put: fail, get: fail, delete: fail, list: fail };
}

interface MockSyncServiceOptions {
  pullShouldFail?: boolean;
  controlPlaneStoreShouldFail?: boolean;
  controlPlaneStoreThrows?: boolean;
}

function createMockSyncService(
  opts: MockSyncServiceOptions = {},
): {
  syncService: DatastoreSyncService;
  calls: { method: string; options?: DatastoreSyncOptions }[];
} {
  const calls: { method: string; options?: DatastoreSyncOptions }[] = [];
  const store = opts.controlPlaneStoreShouldFail
    ? createFailingStore()
    : createMockStore();

  const syncService: DatastoreSyncService = {
    pullChanged(
      options?: DatastoreSyncOptions,
    ): Promise<number> {
      calls.push({ method: "pullChanged", options });
      if (opts.pullShouldFail) {
        return Promise.reject(new Error("S3 unreachable"));
      }
      return Promise.resolve(0);
    },
    pushChanged(
      options?: DatastoreSyncOptions,
    ): Promise<number> {
      calls.push({ method: "pushChanged", options });
      return Promise.resolve(0);
    },
    capabilities(): SyncCapabilities {
      return { controlPlane: true };
    },
    markDirty(): Promise<void> {
      calls.push({ method: "markDirty" });
      return Promise.resolve();
    },
    controlPlaneStore(): ControlPlaneStore {
      calls.push({ method: "controlPlaneStore" });
      if (opts.controlPlaneStoreThrows) {
        throw new Error("Namespace mismatch: bound to root");
      }
      return store;
    },
  };

  return { syncService, calls };
}

Deno.test("initializeControlPlaneVaultForCli: calls pullChanged with namespace before controlPlaneStore", async () => {
  const { syncService, calls } = createMockSyncService();

  const result = await initializeControlPlaneVaultForCli(
    "/tmp/test-repo",
    syncService,
    {
      datastoreConfig: namespacedConfig(),
      catalogInvalidate: () => {},
    },
  );

  assertNotEquals(result, null);

  const pullIndex = calls.findIndex((c) => c.method === "pullChanged");
  const storeIndex = calls.findIndex((c) => c.method === "controlPlaneStore");

  assertNotEquals(pullIndex, -1, "pullChanged must be called");
  assertNotEquals(storeIndex, -1, "controlPlaneStore must be called");
  assertEquals(
    pullIndex < storeIndex,
    true,
    "pullChanged must be called before controlPlaneStore",
  );
  assertEquals(calls[pullIndex].options?.namespace, "my-namespace");
});

Deno.test("initializeControlPlaneVaultForCli: calls catalogInvalidate after pullChanged", async () => {
  const { syncService } = createMockSyncService();

  let invalidated = false;
  await initializeControlPlaneVaultForCli(
    "/tmp/test-repo",
    syncService,
    {
      datastoreConfig: namespacedConfig(),
      catalogInvalidate: () => {
        invalidated = true;
      },
    },
  );

  assertEquals(invalidated, true);
});

Deno.test("initializeControlPlaneVaultForCli: skips pullChanged when no namespace", async () => {
  const { syncService, calls } = createMockSyncService();

  const result = await initializeControlPlaneVaultForCli(
    "/tmp/test-repo",
    syncService,
  );

  assertNotEquals(result, null);

  const pullCalls = calls.filter((c) => c.method === "pullChanged");
  assertEquals(
    pullCalls.length,
    0,
    "pullChanged must not be called without namespace",
  );

  const storeCalls = calls.filter((c) => c.method === "controlPlaneStore");
  assertEquals(storeCalls.length, 1, "controlPlaneStore must still be called");
});

Deno.test("initializeControlPlaneVaultForCli: surfaces a pullChanged failure as a control-plane init error", async () => {
  const { syncService, calls } = createMockSyncService({
    pullShouldFail: true,
  });

  const error = await assertRejects(
    () =>
      initializeControlPlaneVaultForCli(
        "/tmp/test-repo",
        syncService,
        { datastoreConfig: namespacedConfig() },
      ),
    UserError,
  );
  assertStringIncludes(error.message, TOKEN_SECRETS_VAULT_NAME);
  assertStringIncludes(error.message, "remote datastore");
  assertStringIncludes(error.message, "S3 unreachable");
  assertEquals(
    calls.some((c) => c.method === "controlPlaneStore"),
    false,
    "controlPlaneStore must not be reached after pullChanged fails",
  );
});

Deno.test("initializeControlPlaneVaultForCli: surfaces a remote control-plane store failure", async () => {
  const { syncService } = createMockSyncService({
    controlPlaneStoreShouldFail: true,
  });

  const error = await assertRejects(
    () => initializeControlPlaneVaultForCli("/tmp/test-repo", syncService),
    UserError,
  );
  assertStringIncludes(error.message, TOKEN_SECRETS_VAULT_NAME);
  assertStringIncludes(error.message, "remote datastore");
  assertStringIncludes(error.message, "S3 headBucket failed HTTP 403");
});

Deno.test("initializeControlPlaneVaultForCli: surfaces a synchronous controlPlaneStore failure", async () => {
  const { syncService } = createMockSyncService({
    controlPlaneStoreThrows: true,
  });

  const error = await assertRejects(
    () => initializeControlPlaneVaultForCli("/tmp/test-repo", syncService),
    UserError,
  );
  assertStringIncludes(error.message, TOKEN_SECRETS_VAULT_NAME);
  assertStringIncludes(error.message, "remote datastore");
  assertStringIncludes(error.message, "Namespace mismatch: bound to root");
});

Deno.test("initializeControlPlaneVaultForCli: works without sync service", async () => {
  await withTempDir(async (repoDir) => {
    const result = await initializeControlPlaneVaultForCli(repoDir, undefined);

    assertEquals(result.isRemote, false);
  });
});

const KEY_VAULT = "prod-secrets";
const KEY_NAME = "swamp-token-key";

async function setUpExternalKey(
  repoDir: string,
  serveYamlVault = KEY_VAULT,
): Promise<void> {
  await new YamlVaultConfigRepository(repoDir).save(
    VaultConfig.create(crypto.randomUUID(), KEY_VAULT, "local_encryption", {
      auto_generate: true,
    }),
  );
  const vaultService = await VaultService.fromRepository(repoDir);
  await vaultService.put(
    KEY_VAULT,
    KEY_NAME,
    btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32)))),
  );
  await writeServeYaml(repoDir, serveYamlVault);
}

async function writeServeYaml(repoDir: string, vault: string): Promise<void> {
  await Deno.mkdir(swampPath(repoDir), { recursive: true });
  await Deno.writeTextFile(
    join(swampPath(repoDir), "serve.yaml"),
    `token-secrets:\n  vault: ${vault}\n  key: ${KEY_NAME}\n`,
  );
}

async function readKeyRecord(repoDir: string): Promise<Uint8Array> {
  return await Deno.readFile(
    join(swampPath(repoDir), "_control", "token-secrets", "encryption-key"),
  );
}

Deno.test("initializeControlPlaneVaultForCli: uses the token secrets key named in the repo's serve.yaml", async () => {
  await withTempDir(async (repoDir) => {
    await setUpExternalKey(repoDir);

    const result = await initializeControlPlaneVaultForCli(repoDir, undefined);
    await result.provider.put("server-token-a", "secret-a");

    assertEquals(
      classifyTokenKeyRecord(await readKeyRecord(repoDir)).kind,
      "marker",
    );
    assertEquals(await result.provider.get("server-token-a"), "secret-a");
  });
});

Deno.test("initializeControlPlaneVaultForCli: fails closed without a serve.yaml block and never uses the marker's vault", async () => {
  await withTempDir(async (repoDir) => {
    await setUpExternalKey(repoDir);
    await initializeControlPlaneVaultForCli(repoDir, undefined);
    // The vault named in the marker still holds the right key; resolving it
    // from the marker would succeed, so this proves only serve.yaml counts.
    await Deno.remove(join(swampPath(repoDir), "serve.yaml"));

    const error = await assertRejects(
      () => initializeControlPlaneVaultForCli(repoDir, undefined),
      UserError,
    );
    assertStringIncludes(error.message, `vault '${KEY_VAULT}'`);
    assertStringIncludes(error.message, "token-secrets block");
  });
});

Deno.test("initializeControlPlaneVaultForCli: never migrates a co-located key, leaving that to serve", async () => {
  await withTempDir(async (repoDir) => {
    await initializeControlPlaneVaultForCli(repoDir, undefined);
    const keyBefore = await readKeyRecord(repoDir);
    assertEquals(classifyTokenKeyRecord(keyBefore).kind, "legacy");

    await setUpExternalKey(repoDir);
    const error = await assertRejects(
      () => initializeControlPlaneVaultForCli(repoDir, undefined),
      UserError,
    );
    assertStringIncludes(error.message, "Restart swamp serve");
    assertEquals(await readKeyRecord(repoDir), keyBefore);
  });
});

Deno.test("initializeControlPlaneVaultForCli: a malformed serve.yaml does not break token commands on the default path", async () => {
  await withTempDir(async (repoDir) => {
    await Deno.mkdir(swampPath(repoDir), { recursive: true });
    await Deno.writeTextFile(
      join(swampPath(repoDir), "serve.yaml"),
      "port: [unclosed\n",
    );
    const result = await initializeControlPlaneVaultForCli(repoDir, undefined);
    await result.provider.put("server-token-a", "secret-a");
    assertEquals(await result.provider.get("server-token-a"), "secret-a");
    assertEquals(
      classifyTokenKeyRecord(await readKeyRecord(repoDir)).kind,
      "legacy",
    );
  });
});

Deno.test("initializeControlPlaneVaultForCli: a malformed serve.yaml still fails closed on a control plane moved to an external key", async () => {
  await withTempDir(async (repoDir) => {
    await setUpExternalKey(repoDir);
    await initializeControlPlaneVaultForCli(repoDir, undefined);
    await Deno.writeTextFile(
      join(swampPath(repoDir), "serve.yaml"),
      "token-secrets: [unclosed\n",
    );

    const error = await assertRejects(
      () => initializeControlPlaneVaultForCli(repoDir, undefined),
      UserError,
    );
    assertStringIncludes(error.message, `vault '${KEY_VAULT}'`);
  });
});

Deno.test("initializeControlPlaneVaultForCli: rejects _token-secrets as the key's vault", async () => {
  await withTempDir(async (repoDir) => {
    await writeServeYaml(repoDir, TOKEN_SECRETS_VAULT_NAME);

    const error = await assertRejects(
      () => initializeControlPlaneVaultForCli(repoDir, undefined),
      UserError,
    );
    assertStringIncludes(error.message, "token-secrets.vault");
  });
});

Deno.test("initializeControlPlaneVaultForCli: surfaces a corrupted local encryption key", async () => {
  await withTempDir(async (repoDir) => {
    const keyDir = join(swampPath(repoDir), "_control", "token-secrets");
    await Deno.mkdir(keyDir, { recursive: true });
    await Deno.writeFile(
      join(keyDir, "encryption-key"),
      new Uint8Array([1, 2, 3]),
    );

    const error = await assertRejects(
      () => initializeControlPlaneVaultForCli(repoDir, undefined),
      UserError,
    );
    assertStringIncludes(error.message, TOKEN_SECRETS_VAULT_NAME);
    assertStringIncludes(error.message, "local control plane");
    assertStringIncludes(error.message, "Invalid key length");
  });
});

Deno.test("initializeControlPlaneVaultForCli: a namespace serve has not imported takes the root's key and secrets before any key is made", async () => {
  const root = await rootWithSecret("worker-token-wt", "enroll-me");
  const type = registerRootType(root);
  try {
    const { syncService } = createMockSyncService();
    const { provider, store } = await initializeControlPlaneVaultForCli(
      "/tmp/test-repo",
      syncService,
      { datastoreConfig: namespacedConfig(type) },
    );
    assertEquals(await provider.get("worker-token-wt"), "enroll-me");
    assertEquals(
      await store.get("token-secrets/encryption-key"),
      await root.get("token-secrets/encryption-key"),
    );
    assertEquals(await store.get(ROOT_IMPORT_SENTINEL), null);
  } finally {
    datastoreTypeRegistry.invalidateType(type);
  }
});

Deno.test("initializeControlPlaneVaultForCli: never reads the root once serve has imported the namespace", async () => {
  const root = await rootWithSecret("worker-token-wt", "enroll-me");
  let rootLists = 0;
  const list = root.list.bind(root);
  root.list = (prefix) => {
    rootLists++;
    return list(prefix);
  };
  const type = registerRootType(root);
  try {
    const { syncService } = createMockSyncService();
    await syncService.controlPlaneStore!().put(
      ROOT_IMPORT_SENTINEL,
      new TextEncoder().encode("done"),
    );
    await initializeControlPlaneVaultForCli(
      "/tmp/test-repo",
      syncService,
      { datastoreConfig: namespacedConfig(type) },
    );
    assertEquals(rootLists, 0);
  } finally {
    datastoreTypeRegistry.invalidateType(type);
  }
});

Deno.test("initializeControlPlaneVaultForCli: an unreadable root fails closed without making a key", async () => {
  const type = registerRootType(createFailingStore());
  try {
    const { syncService } = createMockSyncService();
    const error = await assertRejects(
      () =>
        initializeControlPlaneVaultForCli(
          "/tmp/test-repo",
          syncService,
          { datastoreConfig: namespacedConfig(type) },
        ),
      UserError,
    );
    assertStringIncludes(error.message, "remote datastore");
    assertStringIncludes(error.message, "HTTP 403");
    assertEquals(
      await syncService.controlPlaneStore!().get(
        "token-secrets/encryption-key",
      ),
      null,
    );
  } finally {
    datastoreTypeRegistry.invalidateType(type);
  }
});

Deno.test("initializeControlPlaneVaultForCli: refuses a namespace key that cannot read the root's secrets", async () => {
  const root = await rootWithSecret("server-token-st", "st");
  const type = registerRootType(root);
  try {
    const { syncService } = createMockSyncService();
    await syncService.controlPlaneStore!().put(
      "token-secrets/encryption-key",
      new Uint8Array(32).fill(7),
    );
    await assertRejects(
      () =>
        initializeControlPlaneVaultForCli(
          "/tmp/test-repo",
          syncService,
          { datastoreConfig: namespacedConfig(type) },
        ),
      RootTokenSecretsConflictError,
    );
  } finally {
    datastoreTypeRegistry.invalidateType(type);
  }
});

Deno.test("initializeControlPlaneVaultForCli: with an external key configured, carrying the root's co-located key leaves its migration to serve", async () => {
  await withTempDir(async (repoDir) => {
    await setUpExternalKey(repoDir);
    const root = await rootWithSecret("server-token-st", "st");
    const type = registerRootType(root);
    try {
      const { syncService } = createMockSyncService();
      const error = await assertRejects(
        () =>
          initializeControlPlaneVaultForCli(repoDir, syncService, {
            datastoreConfig: namespacedConfig(type),
          }),
        UserError,
      );
      assertStringIncludes(error.message, "Restart swamp serve");
      assertEquals(
        await syncService.controlPlaneStore!().get(
          "token-secrets/encryption-key",
        ),
        await root.get("token-secrets/encryption-key"),
      );
    } finally {
      datastoreTypeRegistry.invalidateType(type);
    }
  });
});

Deno.test("initializeControlPlaneVaultForCli: opens the datastore root before binding the namespace", async () => {
  const { syncService, calls } = createMockSyncService();
  const type = registerRootType(
    await rootWithSecret("worker-token-wt", "enroll-me"),
    () => calls.push({ method: "openRoot" }),
  );
  try {
    await initializeControlPlaneVaultForCli("/tmp/test-repo", syncService, {
      datastoreConfig: namespacedConfig(type),
    });
    const order = calls.map((c) => c.method);
    assertEquals(
      order.indexOf("openRoot") < order.indexOf("pullChanged"),
      true,
    );
    assertNotEquals(order.indexOf("openRoot"), -1);
  } finally {
    datastoreTypeRegistry.invalidateType(type);
  }
});
