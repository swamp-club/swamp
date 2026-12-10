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

// deno-lint-ignore-file no-import-prefix
import { assertRejects } from "jsr:@std/assert@1.0.19";
import { join } from "jsr:@std/path@^1.1.4";
import {
  assertV3HostingConformance,
  type V3HostingConformanceOptions,
} from "./v3_hosting_conformance.ts";
import { createInMemoryRemote } from "./in_memory_remote.ts";
import type {
  DatastoreProvider,
  DatastoreStorage,
  DatastoreSyncService,
} from "./datastore_types.ts";

const BUCKET = "in-memory";

async function withDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await Deno.makeTempDir({ prefix: "swamp-v3-hosting-" });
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

/** A v3-capable provider over the in-memory remote, with namespaces kept in a set. */
interface Fixture {
  /** listNamespaces also names every namespace a sync service synced under. */
  namespacesFromData?: boolean;
  /** A sync service refuses any namespace not registered. */
  registeredOnly?: boolean;
}

function hostingOptions(
  dir: string,
  fixture: Fixture = {},
): V3HostingConformanceOptions & { claim(namespace: string): void } {
  const remote = createInMemoryRemote({
    controlPlane: true,
    storage: true,
    replicaPaths: true,
    replicaTarget: { type: "s3", bucket: BUCKET, prefix: "" },
  });
  const claimed = new Map<string, string>();
  let caches = 0;
  const synced = new Set<string>();
  const watched = (service: DatastoreSyncService): DatastoreSyncService => {
    const seen = (namespace: string | undefined) => {
      if (namespace === undefined) return;
      if (fixture.registeredOnly && !claimed.has(namespace)) {
        throw new Error(`${namespace} is not registered`);
      }
      synced.add(namespace);
    };
    return Object.assign(Object.create(service), {
      pullChanged: (options?: { namespace?: string }) => {
        seen(options?.namespace);
        return service.pullChanged(options);
      },
      pushChanged: (options?: { namespace?: string }) => {
        seen(options?.namespace);
        return service.pushChanged(options);
      },
    }) as DatastoreSyncService;
  };
  const openSyncService = (): DatastoreSyncService =>
    watched(remote.connect(join(dir, `cache-${caches++}`)));
  const provider: DatastoreProvider = {
    createLock: () => {
      throw new Error("not used by the suite");
    },
    createVerifier: () => {
      throw new Error("not used by the suite");
    },
    resolveDatastorePath: () => "in-memory://datastore",
    datastoreWideLease: true,
    datastoreControlPlaneStore: () => remote.datastoreControlPlaneStore!(),
    storage: () => remote.storage!(),
    replicaTarget: () => remote.replicaTarget!(),
    replicaPaths: () => remote.replicaPaths!(),
    registerNamespace: (_path, namespace, repoId) => {
      if (claimed.has(namespace)) {
        return Promise.reject(new Error(`${namespace} is already claimed`));
      }
      claimed.set(namespace, repoId);
      return Promise.resolve();
    },
    listNamespaces: () =>
      Promise.resolve([
        ...new Set([
          ...claimed.keys(),
          ...(fixture.namespacesFromData ? synced : []),
        ]),
      ]),
  };
  return {
    provider,
    datastorePath: "in-memory://datastore",
    bucket: BUCKET,
    openSyncService,
    openNamespacedSyncFixture: () => {
      const cacheDir = join(dir, `cache-${caches++}`);
      return Promise.resolve({
        service: watched(remote.connect(cacheDir)),
        cacheDir,
      });
    },
    markNamespaceUpgradedFromSolo: () => Promise.resolve(),
    writeObject: (key, bytes) =>
      Promise.resolve(remote.putReplicaObject!(key, bytes)),
    deleteObject: (key) => Promise.resolve(remote.deleteReplicaObject!(key)),
    objectExists: (key) => remote.objectExists(key),
    claim: (namespace) => claimed.set(namespace, "registered-before"),
  };
}

function withProvider(
  options: V3HostingConformanceOptions,
  change: Partial<DatastoreProvider>,
): V3HostingConformanceOptions {
  return { ...options, provider: { ...options.provider, ...change } };
}

function withoutMember(
  options: V3HostingConformanceOptions,
  member: keyof DatastoreProvider,
): V3HostingConformanceOptions {
  const provider = { ...options.provider };
  delete provider[member];
  return { ...options, provider };
}

/** The provider's storage, with one method replaced by a rejection. */
function storageRejecting(
  options: V3HostingConformanceOptions,
  method: "list" | "delete",
): V3HostingConformanceOptions {
  const open = options.provider.storage!;
  return withProvider(options, {
    storage: (): DatastoreStorage => {
      const storage = open();
      return method === "list"
        ? {
          ...storage,
          capabilities: () => storage.capabilities(),
          list: () => {
            throw new Error("this storage cannot list");
          },
        }
        : {
          ...storage,
          capabilities: () => storage.capabilities(),
          delete: () => Promise.reject(new Error("this storage cannot delete")),
        };
    },
  });
}

Deno.test("assertV3HostingConformance: an in-memory provider with every member conforms", async () => {
  await withDir(async (dir) => {
    await assertV3HostingConformance(hostingOptions(dir));
  });
});

Deno.test("assertV3HostingConformance: names every member hosting needs that the provider lacks", async () => {
  await withDir(async (dir) => {
    for (
      const member of [
        "listNamespaces",
        "replicaPaths",
        "storage",
      ] as const
    ) {
      await assertRejects(
        () =>
          assertV3HostingConformance(
            withoutMember(hostingOptions(dir), member),
          ),
        Error,
        `lacks ${member}()`,
      );
    }
    await assertRejects(
      () =>
        assertV3HostingConformance(
          withProvider(hostingOptions(dir), { datastoreWideLease: false }),
        ),
      Error,
      "lacks datastoreWideLease",
    );
  });
});

Deno.test("assertV3HostingConformance: requires storage that lists and deletes", async () => {
  await withDir(async (dir) => {
    for (const method of ["list", "delete"] as const) {
      await assertRejects(() =>
        assertV3HostingConformance(
          storageRejecting(hostingOptions(dir), method),
        )
      );
    }
  });
});

Deno.test("assertV3HostingConformance: refuses a listNamespaces that lists namespaces on a fresh datastore", async () => {
  await withDir(async (dir) => {
    await assertRejects(
      () =>
        assertV3HostingConformance(
          withProvider(hostingOptions(dir), {
            listNamespaces: () => Promise.resolve(["leftover"]),
          }),
        ),
      Error,
      "lists none",
    );
  });
});

Deno.test("assertV3HostingConformance: refuses a registerNamespace that lets a namespace be claimed twice", async () => {
  await withDir(async (dir) => {
    const options = hostingOptions(dir);
    const claimed: string[] = [];
    await assertRejects(
      () =>
        assertV3HostingConformance(
          withProvider(options, {
            registerNamespace: (_p, namespace) => {
              claimed.push(namespace);
              return Promise.resolve();
            },
            listNamespaces: () => Promise.resolve([...new Set(claimed)]),
          }),
        ),
      Error,
      "already claimed",
    );
  });
});

Deno.test("assertV3HostingConformance: refuses a sync service whose fetchContent rejects a missing key", async () => {
  await withDir(async (dir) => {
    const options = hostingOptions(dir);
    await assertRejects(
      () =>
        assertV3HostingConformance({
          ...options,
          openSyncService: async () => {
            const service = await options.openSyncService();
            return Object.assign(Object.create(service), {
              fetchContent: () => Promise.reject(new Error("not found")),
            }) as DatastoreSyncService;
          },
        }),
      Error,
      "not found",
    );
  });
});

Deno.test("assertV3HostingConformance: judges listNamespaces on the fresh datastore, before its own checks sync a namespace", async () => {
  await withDir(async (dir) => {
    await assertV3HostingConformance(
      hostingOptions(dir, { namespacesFromData: true }),
    );
  });
});

Deno.test("assertV3HostingConformance: a backend that syncs only registered namespaces conforms when given one", async () => {
  await withDir(async (dir) => {
    const options = hostingOptions(dir, { registeredOnly: true });
    const namespace = `registered-${crypto.randomUUID().slice(0, 8)}`;
    options.claim(namespace);
    // the namespaced-push case syncs a namespace of its own, so it is left out
    const {
      openNamespacedSyncFixture: _fixture,
      markNamespaceUpgradedFromSolo: _mark,
      ...rest
    } = options;
    await assertV3HostingConformance({ ...rest, namespace });
  });
});
