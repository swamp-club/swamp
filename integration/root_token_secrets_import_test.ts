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
import { join } from "@std/path";
import { initializeControlPlaneVaultForCli } from "../src/cli/control_plane_vault.ts";
import type { ControlPlaneStore } from "../src/domain/datastore/control_plane_store.ts";
import type { CustomDatastoreConfig } from "../src/domain/datastore/datastore_config.ts";
import type { DatastoreProvider } from "../src/domain/datastore/datastore_provider.ts";
import type { DatastoreSyncService } from "../src/domain/datastore/datastore_sync_service.ts";
import { datastoreTypeRegistry } from "../src/domain/datastore/datastore_type_registry.ts";
import { ControlPlaneVaultProvider } from "../src/domain/vaults/control_plane_vault_provider.ts";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import { FileSystemControlPlaneStore } from "../src/infrastructure/persistence/fs_control_plane_store.ts";
import {
  importRootControlPlane,
  readRootControlPlane,
  ROOT_IMPORT_SENTINEL,
  RootTokenSecretsConflictError,
} from "../src/infrastructure/persistence/root_control_plane_import.ts";

await initializeLogging({});

const NAMESPACE = "team-a";
const OLD_SECRETS: Record<string, string> = {
  "worker-token-wt": "wt-secret",
  "server-token-st": "st-secret",
};

interface Bucket {
  readonly repoDir: string;
  readonly root: FileSystemControlPlaneStore;
  readonly namespaced: FileSystemControlPlaneStore;
  readonly config: CustomDatastoreConfig;
  readonly syncService: DatastoreSyncService;
}

/**
 * a bucket's root and namespace control planes as two filesystem stores, read
 * through a datastore type that opens the root the way serve and the CLI do
 */
async function withBucket(fn: (bucket: Bucket) => Promise<void>) {
  const dir = await Deno.makeTempDir({ prefix: "swamp-root-token-import-" });
  const type = `root-token-import-${crypto.randomUUID()}`;
  const root = new FileSystemControlPlaneStore(join(dir, "root"));
  const namespaced = new FileSystemControlPlaneStore(
    join(dir, "root", NAMESPACE),
  );
  const rootSync = { controlPlaneStore: () => root };
  datastoreTypeRegistry.register({
    type,
    name: type,
    description: type,
    isBuiltIn: false,
    createProvider: () =>
      ({ createSyncService: () => rootSync }) as unknown as DatastoreProvider,
  });
  const syncService = {
    capabilities: () => ({ controlPlane: true }),
    pullChanged: () => Promise.resolve(0),
    pushChanged: () => Promise.resolve(0),
    markDirty: () => Promise.resolve(),
    controlPlaneStore: () => namespaced,
  } as unknown as DatastoreSyncService;
  const repoDir = join(dir, "repo");
  await Deno.mkdir(repoDir);
  try {
    await fn({
      repoDir,
      root,
      namespaced,
      syncService,
      config: {
        type,
        config: {},
        datastorePath: join(dir, "root"),
        cachePath: join(dir, "cache"),
        namespace: NAMESPACE,
      },
    });
  } finally {
    datastoreTypeRegistry.invalidateType(type);
    if (Deno.build.os === "windows") {
      // Best-effort: EBUSY can fire when V8 hasn't GC'd native
      // handles yet. Temp dir is ephemeral, OS reclaims.
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(dir, { recursive: true });
    }
  }
}

async function mintAtRoot(root: ControlPlaneStore): Promise<void> {
  const vault = new ControlPlaneVaultProvider(root);
  await vault.initialize();
  for (const [name, value] of Object.entries(OLD_SECRETS)) {
    await vault.put(name, value);
  }
}

async function serveBootImport(bucket: Bucket): Promise<number> {
  const read = await readRootControlPlane(bucket.root);
  assertEquals(read.errors, []);
  const imported = await importRootControlPlane(
    read.records,
    bucket.namespaced,
    NAMESPACE,
  );
  return imported.created;
}

async function assertOldSecretsRead(store: ControlPlaneStore): Promise<void> {
  const vault = new ControlPlaneVaultProvider(store);
  await vault.initialize();
  for (const [name, value] of Object.entries(OLD_SECRETS)) {
    assertEquals(await vault.get(name), value);
  }
}

Deno.test("root token secrets import: a token command before serve's first namespaced boot keeps every old token readable", async () => {
  await withBucket(async (bucket) => {
    await mintAtRoot(bucket.root);

    const { provider } = await initializeControlPlaneVaultForCli(
      bucket.repoDir,
      bucket.syncService,
      { datastoreConfig: bucket.config },
    );
    assertEquals(await provider.get("worker-token-wt"), "wt-secret");
    await provider.put("worker-token-new", "new-secret");

    assertEquals(await serveBootImport(bucket), 0);
    assert(await bucket.namespaced.get(ROOT_IMPORT_SENTINEL) !== null);
    assertEquals(
      await bucket.namespaced.get("token-secrets/encryption-key"),
      await bucket.root.get("token-secrets/encryption-key"),
    );
    await assertOldSecretsRead(bucket.namespaced);
  });
});

Deno.test("root token secrets import: serve refuses a namespace key that cannot read the root's secrets, and imports once it is removed", async () => {
  await withBucket(async (bucket) => {
    await mintAtRoot(bucket.root);
    const stray = new ControlPlaneVaultProvider(bucket.namespaced);
    await stray.initialize();

    await assertRejects(
      () => serveBootImport(bucket),
      RootTokenSecretsConflictError,
    );
    assertEquals(await bucket.namespaced.get(ROOT_IMPORT_SENTINEL), null);
    assertEquals(await bucket.namespaced.list("token-secrets/values/"), []);

    await bucket.namespaced.delete("token-secrets/encryption-key");
    assertEquals(await serveBootImport(bucket), 3);
    await assertOldSecretsRead(bucket.namespaced);
  });
});

Deno.test("root token secrets import: token commands leave a namespace serve already imported as it is", async () => {
  await withBucket(async (bucket) => {
    await mintAtRoot(bucket.root);
    await bucket.namespaced.put(
      ROOT_IMPORT_SENTINEL,
      new TextEncoder().encode("done"),
    );

    const { provider } = await initializeControlPlaneVaultForCli(
      bucket.repoDir,
      bucket.syncService,
      { datastoreConfig: bucket.config },
    );
    assertEquals(await bucket.namespaced.list("token-secrets/values/"), []);
    await provider.put("worker-token-new", "new-secret");
    assertEquals(await provider.get("worker-token-new"), "new-secret");
  });
});

Deno.test("root token secrets import: a namespace that booted against an empty root keeps working after another repository mints at the root", async () => {
  await withBucket(async (bucket) => {
    assertEquals(await serveBootImport(bucket), 0);
    assert(await bucket.namespaced.get(ROOT_IMPORT_SENTINEL) !== null);
    const { provider } = await initializeControlPlaneVaultForCli(
      bucket.repoDir,
      bucket.syncService,
      { datastoreConfig: bucket.config },
    );
    await provider.put("worker-token-own", "own-secret");

    await mintAtRoot(bucket.root);

    const again = await initializeControlPlaneVaultForCli(
      bucket.repoDir,
      bucket.syncService,
      { datastoreConfig: bucket.config },
    );
    assertEquals(await again.provider.get("worker-token-own"), "own-secret");
    assertEquals(await serveBootImport(bucket), 0);
    assertEquals(await bucket.namespaced.list("token-secrets/values/"), [
      "token-secrets/values/worker-token-own",
    ]);
  });
});

Deno.test("root token secrets import: a namespace with its own tokens and no sentinel keeps them, leaving the root's behind", async () => {
  await withBucket(async (bucket) => {
    const own = new ControlPlaneVaultProvider(bucket.namespaced);
    await own.initialize();
    await own.put("worker-token-own", "own-secret");
    await mintAtRoot(bucket.root);

    const { provider } = await initializeControlPlaneVaultForCli(
      bucket.repoDir,
      bucket.syncService,
      { datastoreConfig: bucket.config },
    );
    assertEquals(await provider.get("worker-token-own"), "own-secret");

    const read = await readRootControlPlane(bucket.root);
    const imported = await importRootControlPlane(
      read.records,
      bucket.namespaced,
      NAMESPACE,
    );
    assertEquals(imported.tokenSecretsSkipped, 2);
    assert(await bucket.namespaced.get(ROOT_IMPORT_SENTINEL) !== null);
    assertEquals(await provider.get("worker-token-own"), "own-secret");
  });
});

Deno.test("root token secrets import: a co-tenant's root is left alone once the refused namespace is marked imported", async () => {
  await withBucket(async (bucket) => {
    const own = new ControlPlaneVaultProvider(bucket.namespaced);
    await own.initialize();
    const ownKey = await bucket.namespaced.get("token-secrets/encryption-key");
    await mintAtRoot(bucket.root);
    await assertRejects(
      () => serveBootImport(bucket),
      RootTokenSecretsConflictError,
    );

    await bucket.namespaced.put(
      ROOT_IMPORT_SENTINEL,
      new TextEncoder().encode("kept"),
    );
    assertEquals(await serveBootImport(bucket), 0);
    const { provider } = await initializeControlPlaneVaultForCli(
      bucket.repoDir,
      bucket.syncService,
      { datastoreConfig: bucket.config },
    );
    await provider.put("worker-token-own", "own-secret");
    assertEquals(
      await bucket.namespaced.get("token-secrets/encryption-key"),
      ownKey,
    );
    assertEquals(await bucket.namespaced.list("token-secrets/values/"), [
      "token-secrets/values/worker-token-own",
    ]);
  });
});
