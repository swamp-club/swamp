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
import { assert, assertEquals, assertRejects } from "jsr:@std/assert@1.0.19";
import {
  assertWritableDatastoreControlPlaneStoreConformance,
  type NamespacedSyncFixture,
} from "./control_plane_conformance.ts";
import type {
  DatastoreProvider,
  DatastoreSyncService,
  WritableDatastoreControlPlaneStore,
} from "./datastore_types.ts";
import { assertReplicaPathConformance } from "./replica_path_conformance.ts";
import { assertReplicaTargetConformance } from "./replica_target_conformance.ts";
import { assertStorageConformance } from "./storage_conformance.ts";

/** Options for {@link assertV3HostingConformance}. */
export interface V3HostingConformanceOptions {
  /** The provider under test, configured on a fresh, empty datastore root. */
  provider: DatastoreProvider;
  /** The path the provider's `resolveDatastorePath` gives for this datastore. */
  datastorePath: string;
  /** The bucket the provider is configured with. */
  bucket: string;
  /**
   * A sync service on the same datastore, each call with a cache of its own,
   * as the provider's `createSyncService` builds it.
   */
  openSyncService: () => DatastoreSyncService | Promise<DatastoreSyncService>;
  /**
   * The namespace the control-plane checks sync under, for a backend that only
   * syncs registered namespaces: register it before the suite runs. Default:
   * a fresh one per run.
   */
  namespace?: string;
  /** See `assertWritableDatastoreControlPlaneStoreConformance`. */
  openNamespacedSyncFixture?: () => Promise<NamespacedSyncFixture>;
  /** See `assertWritableDatastoreControlPlaneStoreConformance`. */
  markNamespaceUpgradedFromSolo?: (namespace: string) => Promise<void>;
  /** Writes `bytes` at the bucket key `key` with the test's own client. */
  writeObject: (key: string, bytes: Uint8Array) => Promise<void>;
  /** Deletes the object at `key` with the test's own client. */
  deleteObject: (key: string) => Promise<void>;
  /** Whether an object exists at `key`, read with the test's own client. */
  objectExists: (key: string) => Promise<boolean>;
  /** See `assertStorageConformance`. */
  setLastModified?(
    namespace: string,
    sha256: string,
    date: Date,
  ): Promise<void>;
  /** How many concurrent writers the store and storage checks race. */
  concurrency?: number;
}

/** What `datastore setup --format 3` reads to tell whether a bucket holds v2 data. */
const V2_INDEX_KEY = ".datastore-index.json";

/**
 * Checks that a provider can host a v3 datastore: everything swamp requires of
 * it together, on one datastore.
 *
 * - It declares every member hosting needs: `datastoreWideLease` as the
 *   literal `true`, `datastoreControlPlaneStore()`, `storage()`,
 *   `replicaTarget()`, `replicaPaths()` and `listNamespaces()`. Every missing
 *   member is reported at once.
 * - While the datastore is still fresh: `listNamespaces` gives `[]`, or only
 *   `namespace` when one is given, and a sync service's `fetchContent` gives
 *   `null` for the v2 index key setup reads. With `registerNamespace`, a
 *   registered namespace is listed and a second claim of it rejects; this
 *   registers a namespace of its own, so give the suite a scratch datastore.
 * - The writable control-plane store passes
 *   `assertWritableDatastoreControlPlaneStoreConformance`, under `namespace`
 *   when one is given.
 * - `storage()` passes `assertStorageConformance` with nothing declared
 *   unsupported: setup lists the chunks, and chunk collection lists and
 *   deletes them in every namespace.
 * - The replica target and paths pass `assertReplicaTargetConformance` and
 *   `assertReplicaPathConformance`.
 *
 * Not checked: that Litestream replicates to and restores from the target,
 * which needs the Litestream binary and the backend's credentials.
 *
 * ```ts
 * import { assertV3HostingConformance } from "@swamp-club/swamp-testing";
 *
 * Deno.test("v3 hosting conformance", async () => {
 *   await assertV3HostingConformance({ provider, datastorePath, bucket, ... });
 * });
 * ```
 */
export async function assertV3HostingConformance(
  options: V3HostingConformanceOptions,
): Promise<void> {
  const provider = options.provider;
  const missing: string[] = [];
  if (provider.datastoreWideLease !== true) missing.push("datastoreWideLease");
  if (typeof provider.datastoreControlPlaneStore !== "function") {
    missing.push("datastoreControlPlaneStore()");
  }
  if (typeof provider.storage !== "function") missing.push("storage()");
  if (typeof provider.replicaTarget !== "function") {
    missing.push("replicaTarget()");
  }
  if (typeof provider.replicaPaths !== "function") {
    missing.push("replicaPaths()");
  }
  if (typeof provider.listNamespaces !== "function") {
    missing.push("listNamespaces()");
  }
  assertEquals(
    missing,
    [],
    `A v3 datastore needs every one of these; the provider lacks ${
      missing.join(", ")
    }`,
  );
  // the datastore is fresh only until the part suites below write to it
  assertEquals(
    await provider.listNamespaces!(options.datastorePath),
    options.namespace === undefined ? [] : [options.namespace],
    options.namespace === undefined
      ? "listNamespaces on a fresh datastore lists none"
      : "listNamespaces on a fresh datastore lists only the namespace given",
  );
  const service = await options.openSyncService();
  assert(
    typeof service.fetchContent === "function",
    "setup reads the bucket for v2 data through the sync service's fetchContent",
  );
  assertEquals(
    await service.fetchContent(V2_INDEX_KEY, {
      signal: new AbortController().signal,
    }),
    null,
    "fetchContent of a key the datastore does not hold gives null",
  );
  if (provider.registerNamespace) {
    const namespace = `conformance-ns-${crypto.randomUUID().slice(0, 8)}`;
    await provider.registerNamespace(
      options.datastorePath,
      namespace,
      crypto.randomUUID(),
    );
    assert(
      (await provider.listNamespaces!(options.datastorePath)).includes(
        namespace,
      ),
      "listNamespaces lists a registered namespace",
    );
    await assertRejects(
      () =>
        provider.registerNamespace!(
          options.datastorePath,
          namespace,
          crypto.randomUUID(),
        ),
      Error,
      undefined,
      "registerNamespace rejects a namespace already claimed",
    );
  }

  const openDatastoreStore = () =>
    provider
      .datastoreControlPlaneStore!() as WritableDatastoreControlPlaneStore;
  const openStorage = () => provider.storage!();
  const replicaTarget = () => provider.replicaTarget!();

  await assertWritableDatastoreControlPlaneStoreConformance({
    openDatastoreStore,
    openSyncService: options.openSyncService,
    ...(options.namespace !== undefined
      ? { namespace: options.namespace }
      : {}),
    ...(options.openNamespacedSyncFixture
      ? { openNamespacedSyncFixture: options.openNamespacedSyncFixture }
      : {}),
    ...(options.markNamespaceUpgradedFromSolo
      ? { markNamespaceUpgradedFromSolo: options.markNamespaceUpgradedFromSolo }
      : {}),
    ...(options.concurrency !== undefined
      ? { concurrency: options.concurrency }
      : {}),
  });
  await assertStorageConformance(openStorage, {
    ...(options.concurrency !== undefined
      ? { concurrency: options.concurrency }
      : {}),
    ...(options.setLastModified
      ? { setLastModified: options.setLastModified }
      : {}),
  });
  await assertReplicaTargetConformance({
    replicaTarget,
    bucket: options.bucket,
    openStorage,
    openDatastoreStore,
    objectExists: options.objectExists,
  });
  await assertReplicaPathConformance({
    replicaTarget,
    openReplicaPaths: () => provider.replicaPaths!(),
    openStorage,
    writeObject: options.writeObject,
    deleteObject: options.deleteObject,
    objectExists: options.objectExists,
  });
}
