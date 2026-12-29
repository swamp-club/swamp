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
import { dirname, join } from "jsr:@std/path@^1.1.4";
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
  /** The bucket the provider is configured with; only with a replica target. */
  bucket?: string;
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
  /** Writes `bytes` at the bucket key `key` with the test's own client; only with a replica target. */
  writeObject?: (key: string, bytes: Uint8Array) => Promise<void>;
  /** Deletes the object at `key` with the test's own client; only with a replica target. */
  deleteObject?: (key: string) => Promise<void>;
  /** Whether an object exists at `key`, read with the test's own client; only with a replica target. */
  objectExists?: (key: string) => Promise<boolean>;
  /** See `assertStorageConformance`. */
  setLastModified?(
    namespace: string,
    sha256: string,
    date: Date,
  ): Promise<void>;
  /** How many concurrent writers the store and storage checks race. */
  concurrency?: number;
}

/** Which branch {@link assertV3HostingConformance} ran. */
export type V3HostingBranch =
  | "replica target declared"
  | "bridged: replica target not declared";

/** What {@link assertV3HostingConformance} checked. */
export interface V3HostingConformanceResult {
  readonly branch: V3HostingBranch;
  /**
   * Why the writable control-plane suite skipped its namespaced-push case,
   * which proves `datastoreWideLease`; absent when it ran. A host runs it at
   * least once, with `openNamespacedSyncFixture` and
   * `markNamespaceUpgradedFromSolo`.
   */
  readonly namespacedPushSkipped?: string;
  /**
   * Why `holdsV2Data` was not checked after a v2 push; absent when it was, or
   * when the provider does not declare it. The check needs
   * `openNamespacedSyncFixture`.
   */
  readonly holdsV2DataSkipped?: string;
}

/** The storage namespace that holds a bridged replica's bytes. */
const REPLICA_NAMESPACE = "_replica";
/** The smallest maxChunkBytes a bridged host may declare. */
const MIN_BRIDGED_CHUNK_BYTES = 4 * 1024 * 1024;
/** The largest control-plane value swamp writes. */
const MAX_RECORD_BYTES = 64 * 1024;
/** The longest control-plane key swamp writes. */
const MAX_KEY_BYTES = 512;

/** What `datastore setup --format 3` reads to tell whether a bucket holds v2 data. */
const V2_INDEX_KEY = ".datastore-index.json";

/**
 * Checks that a provider can host a v3 datastore: everything swamp requires of
 * it together, on one datastore.
 *
 * - It declares every member hosting needs: `datastoreWideLease` as the
 *   literal `true`, `datastoreControlPlaneStore()`, `storage()` and
 *   `listNamespaces()`, and `replicaTarget()` with `replicaPaths()` or neither.
 *   Every missing member is reported at once.
 * - While the datastore is still fresh: `listNamespaces` gives `[]`, or only
 *   `namespace` when one is given; `holdsV2Data`, when declared, gives
 *   `false`; and a sync service's `fetchContent` gives `null` for the v2 index
 *   key setup reads.
 * - The writable control-plane store passes
 *   `assertWritableDatastoreControlPlaneStoreConformance`, under `namespace`
 *   when one is given.
 * - `storage()` passes `assertStorageConformance` with nothing declared
 *   unsupported: setup lists the chunks, and chunk collection lists and
 *   deletes them in every namespace.
 * - Last, with `registerNamespace`: a registered namespace is listed and a
 *   second claim of it rejects, which leaves a namespace registered, so give
 *   the suite a scratch datastore; and `holdsV2Data`, when declared, gives
 *   `true` once a v2 push has written data (needs `openNamespacedSyncFixture`).
 * - **"replica target declared"** (Litestream writes the store directly): the
 *   replica target and paths pass `assertReplicaTargetConformance` and
 *   `assertReplicaPathConformance`, which need `bucket`, `writeObject`,
 *   `deleteObject` and `objectExists`.
 * - **"bridged: replica target not declared"** (swamp ships the replica through
 *   `storage()`): a chunk of exactly `maxChunkBytes` round-trips whole and one
 *   byte more is refused; the `_replica` namespace round-trips and stays out of
 *   other namespaces' `list`; a 64 KiB control-plane record and a 512-byte key
 *   round-trip; and `list(prefix)` matches the prefix's literal characters.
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
): Promise<V3HostingConformanceResult> {
  const provider = options.provider;
  const missing: string[] = [];
  if (provider.datastoreWideLease !== true) missing.push("datastoreWideLease");
  if (typeof provider.datastoreControlPlaneStore !== "function") {
    missing.push("datastoreControlPlaneStore()");
  }
  if (typeof provider.storage !== "function") missing.push("storage()");
  const hasTarget = typeof provider.replicaTarget === "function";
  if (hasTarget !== (typeof provider.replicaPaths === "function")) {
    missing.push(
      "a replica pair: declare both replicaTarget() and replicaPaths(), or neither",
    );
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
  if (provider.holdsV2Data !== undefined) {
    assertEquals(
      await provider.holdsV2Data(options.datastorePath),
      false,
      "holdsV2Data on a fresh datastore must be false",
    );
  }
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

  const openDatastoreStore = () =>
    provider
      .datastoreControlPlaneStore!() as WritableDatastoreControlPlaneStore;
  const openStorage = () => provider.storage!();
  const replicaTarget = () => provider.replicaTarget!();

  const writable = await assertWritableDatastoreControlPlaneStoreConformance({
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
  const skipped = writable.namespacedPushSkipped === undefined
    ? {}
    : { namespacedPushSkipped: writable.namespacedPushSkipped };
  await assertStorageConformance(openStorage, {
    ...(options.concurrency !== undefined
      ? { concurrency: options.concurrency }
      : {}),
    ...(options.setLastModified
      ? { setLastModified: options.setLastModified }
      : {}),
  });
  // last: a registry kept in the control plane leaves a record behind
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
  const v2 = await assertHoldsV2DataAfterPush(options);
  if (!hasTarget) {
    await assertBridgeConformance(openStorage, openDatastoreStore);
    return {
      branch: "bridged: replica target not declared",
      ...skipped,
      ...v2,
    };
  }
  const { bucket, writeObject, deleteObject, objectExists } = options;
  if (
    bucket === undefined || writeObject === undefined ||
    deleteObject === undefined || objectExists === undefined
  ) {
    throw new Error(
      "the replica target branch needs bucket, writeObject, deleteObject and objectExists",
    );
  }
  await assertReplicaTargetConformance({
    replicaTarget,
    bucket,
    openStorage,
    openDatastoreStore,
    objectExists,
  });
  await assertReplicaPathConformance({
    replicaTarget,
    openReplicaPaths: () => provider.replicaPaths!(),
    openStorage,
    writeObject,
    deleteObject,
    objectExists,
  });
  return { branch: "replica target declared", ...skipped, ...v2 };
}

/** setup's v2 check: a provider that answers it must see what a v2 push wrote */
async function assertHoldsV2DataAfterPush(
  options: V3HostingConformanceOptions,
): Promise<{ holdsV2DataSkipped?: string }> {
  const holds = options.provider.holdsV2Data;
  if (holds === undefined) return {};
  if (options.openNamespacedSyncFixture === undefined) {
    return { holdsV2DataSkipped: "no openNamespacedSyncFixture was given" };
  }
  const fixture = await options.openNamespacedSyncFixture();
  const relPath = `data/conformance/v2-probe-${crypto.randomUUID()}`;
  const path = join(fixture.cacheDir, ...relPath.split("/"));
  await fixture.service.pullChanged();
  await fixture.service.markDirty({ relPath });
  await Deno.mkdir(dirname(path), { recursive: true });
  await Deno.writeTextFile(path, "{}");
  await fixture.service.pushChanged();
  assertEquals(
    await holds.call(options.provider, options.datastorePath),
    true,
    "holdsV2Data must be true once a v2 sync push has written data",
  );
  return {};
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    bytes as Uint8Array<ArrayBuffer>,
  );
  return Array.from(
    new Uint8Array(digest),
    (b) => b.toString(16).padStart(2, "0"),
  ).join("");
}

/** what swamp relies on when it ships a Litestream replica through the extension */
async function assertBridgeConformance(
  openStorage: () => ReturnType<NonNullable<DatastoreProvider["storage"]>>,
  openDatastoreStore: () => WritableDatastoreControlPlaneStore,
): Promise<void> {
  const signal = () => AbortSignal.timeout(60_000);
  const storage = await openStorage();
  // swamp never cuts a chunk over 16 MiB, so a larger declared limit is
  // checked there rather than allocated in full
  const declared = storage.capabilities().maxChunkBytes;
  // a record names every chunk of a file in at most 64 KiB, so smaller chunks
  // cannot replicate a large database
  assert(
    declared >= MIN_BRIDGED_CHUNK_BYTES,
    `a bridged host's maxChunkBytes must be at least ${MIN_BRIDGED_CHUNK_BYTES} (4 MiB); it declares ${declared}`,
  );
  const max = Math.min(declared, 16 * 1024 * 1024);
  const exact = new Uint8Array(max);
  crypto.getRandomValues(exact.subarray(0, Math.min(max, 65_536)));
  exact[max - 1] = 0x5a;
  const exactSha = await sha256Hex(exact);
  await storage.put(REPLICA_NAMESPACE, exactSha, exact, signal());
  const back = await storage.get(REPLICA_NAMESPACE, exactSha, signal());
  assert(
    back !== null && back.byteLength === max &&
      await sha256Hex(back) === exactSha,
    `a put of exactly maxChunkBytes (${max}) must store the chunk whole`,
  );
  if (declared === max) {
    const over = new Uint8Array(max + 1);
    over[max] = 0xa5;
    const overSha = await sha256Hex(over);
    await assertRejects(
      () => storage.put(REPLICA_NAMESPACE, overSha, over, signal()),
      Error,
      undefined,
      `a put over maxChunkBytes (${max} + 1) must reject, never skip silently`,
    );
    assertEquals(
      await storage.get(REPLICA_NAMESPACE, overSha, signal()),
      null,
      "a refused over-size put stores nothing",
    );
  }
  const other = `conformance-${crypto.randomUUID().slice(0, 8)}`;
  for await (const chunk of storage.list(other, signal())) {
    assert(
      chunk.sha256 !== exactSha,
      "the _replica namespace's chunks must not appear in another namespace's list",
    );
  }
  const listed: string[] = [];
  for await (const chunk of storage.list(REPLICA_NAMESPACE, signal())) {
    listed.push(chunk.sha256);
  }
  assert(
    listed.includes(exactSha),
    "storage must accept and list the reserved _replica namespace",
  );
  await storage.delete(REPLICA_NAMESPACE, exactSha, signal());

  const store = openDatastoreStore();
  const run = crypto.randomUUID().slice(0, 8);
  const big = new Uint8Array(MAX_RECORD_BYTES);
  crypto.getRandomValues(big.subarray(0, 65_536));
  const bigKey = `replica/conformance-${run}/record`;
  await store.put(bigKey, big);
  const bigBack = await store.get(bigKey);
  assert(
    bigBack !== null && await sha256Hex(bigBack) === await sha256Hex(big),
    `a ${MAX_RECORD_BYTES}-byte control-plane record must round-trip`,
  );
  const stem = `replica/conformance-${run}/`;
  const longKey = stem + "k".repeat(MAX_KEY_BYTES - stem.length);
  await store.put(longKey, new Uint8Array([1]));
  assertEquals(
    await store.get(longKey),
    new Uint8Array([1]),
    `a ${MAX_KEY_BYTES}-byte control-plane key must round-trip`,
  );
  const dotted = `replica/conformance-${run}/a.b/`;
  const lookalike = `replica/conformance-${run}/aXb/x`;
  await store.put(`${dotted}x`, new Uint8Array([2]));
  await store.put(lookalike, new Uint8Array([3]));
  assertEquals(
    await store.list(dotted),
    [`${dotted}x`],
    "list(prefix) must match the prefix's literal characters",
  );
  for (const key of [bigKey, longKey, `${dotted}x`, lookalike]) {
    await store.delete(key);
  }
}
