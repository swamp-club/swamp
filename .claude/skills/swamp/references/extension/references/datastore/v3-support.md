# Add v3 Support and the Control Plane to a Datastore Extension

Follow these steps when a user asks to "add v3 support", "support the control
plane" or "make my datastore host v3". Member signatures are in
[api.md](api.md); suite options are in [testing.md](testing.md).

## Contents

- [Step 0: Tell the user what to expect](#step-0-tell-the-user-what-to-expect)
- [Step 1: Inventory](#step-1-inventory)
- [Step 2: The control-plane store](#step-2-the-control-plane-store)
- [Step 3: Chunk storage](#step-3-chunk-storage)
- [Step 4: Namespaces, the v2 probe and the lease flag](#step-4-namespaces-the-v2-probe-and-the-lease-flag)
- [Step 5: Errors swamp retries](#step-5-errors-swamp-retries)
- [Step 6: Conformance against a real store](#step-6-conformance-against-a-real-store)
- [Step 7: End-to-end check](#step-7-end-to-end-check)
- [Step 8: Migration (optional)](#step-8-migration-optional)
- [Worked example: MongoDB](#worked-example-mongodb)

## Step 0: Tell the user what to expect

Any backend that can meet Steps 2 and 3 can host v3. Swamp keeps the commit log
in a local SQLite database and replicates it with Litestream:

- **S3 or GCS backends** can let Litestream write the bucket directly, by
  declaring `replicaTarget()` and `replicaPaths()` together.
- **Every other backend** (MongoDB, a database, an API) declares neither. Swamp
  then ships the replica through the extension's own `storage()` and
  control-plane store.

Tell the user up front:

- **Platform:** Litestream runs locally, so a v3 datastore runs on macOS and
  Linux only.
- **Existing v2 datastores:** on a backend without `replicaTarget()`, users can
  move one to v3 with `swamp datastore migrate-v3` only when the extension adds
  the migration members in Step 8.
- **Latency:** the store's `put` latency becomes part of every write's
  confirmation time.
- **Replica checks (no `replicaTarget()`):** swamp checks the replica it ships
  into `storage()` (all chunks present every 15 minutes, a full download and
  restore daily) only in a long-running process such as `swamp serve`. A CLI
  command stops them when it exits, so with CLI use alone damage in the store
  shows up when a clone or restore fails; the writer's copy still holds every
  commit.
- **A real store:** the conformance suite runs against a live instance of the
  backend, never a mock (for example a local container).

## Step 1: Inventory

Read the extension's provider (`createProvider`'s return value) and list what it
has:

| Member                                                 | Needed for                                           |
| ------------------------------------------------------ | ---------------------------------------------------- |
| `createLock`, `createVerifier`, `resolveDatastorePath` | every datastore                                      |
| `createSyncService` with `fetchContent`                | v3 setup's check for v2 data                         |
| `controlPlaneStore()` with `putIfAbsent`               | v3 (namespace binding), v2 serve state, signal waits |
| `datastoreControlPlaneStore()`, writable               | v3                                                   |
| `datastoreWideLease: true`                             | v3                                                   |
| `storage()` (`storage/1`)                              | v3                                                   |
| `listNamespaces()` (and `registerNamespace()`)         | v3 setup                                             |
| `holdsV2Data()`                                        | v3 setup, when v2 data isn't bucket-style            |
| `replicaTarget()` and `replicaPaths()`                 | only S3 or GCS, both or neither                      |

Swamp refuses a provider that declares one of `replicaTarget()` and
`replicaPaths()` without the other: "declare both replicaTarget() and
replicaPaths(), or neither".

Check the extension's local copies of swamp's types (for example
`DatastoreSyncService`, `DatastoreSyncOptions`) against
`jsr:@swamp-club/swamp-testing@^0.20261210.89` (the first release with the
bridged hosting checks) or later, and add what's missing (`fetchContent`,
`controlPlaneStore`, `namespace` on the options). Import
`@swamp-club/swamp-testing` only from test files: the extension packager follows
type-only imports too, and would try to bundle the test library.

## Step 2: The control-plane store

Swamp keeps small records under `_control/`: token secrets, schedules, waits,
leases, the writer lease's fence records and, on a bridged backend, the
replica's manifest. `datastoreControlPlaneStore()` returns a writable store at
the datastore-wide root. It binds no namespace and shares no state with a sync
service. Building it is cheap: no request until the first call. Scope it, and
`storage()`, to exactly what one config names as a datastore (for example a
tenant plus a namespace): setup refuses a control plane that already holds
another datastore's records.

| Method         | Guarantee                                                                                  |
| -------------- | ------------------------------------------------------------------------------------------ |
| `get`          | `null` only for a missing key; every other failure rejects; rejects when its signal aborts |
| `put`          | overwrites                                                                                 |
| `putIfAbsent`  | atomic create: of concurrent creates of one key, exactly one returns `true`                |
| `delete`       | removing a missing key succeeds                                                            |
| `list(prefix)` | every key starting with `prefix`, matched on its literal characters, keys returned in full |

Rules every backend meets:

1. **Durable before it resolves:** `put`, `putIfAbsent` and `delete` are durable
   when they resolve, and a later `get` from any handle sees them. On a
   replicated store, acknowledge only after a majority has the write, and read
   from the primary or with majority read concern. Otherwise the writer lease
   can fork after a failover. No test can catch this, so build it in.
2. **Sizes:** a value can be up to 64 KiB, and a key up to 512 bytes of
   printable ASCII: a relative path with no leading `/`.
3. **Literal prefixes:** a store that lists with regular expressions escapes the
   prefix (keys contain `.`).

**The sync service's `controlPlaneStore()`** is required too, even for a
datastore that will only ever be v3, with the same guarantees and this binding:

- **Before the service is bound:** it reads and writes the datastore-wide
  `_control/` records, the same ones `datastoreControlPlaneStore()` sees.
- **After a `pullChanged` or `pushChanged` with `options.namespace` binds it:**
  it reads and writes that namespace's own records, apart from the
  datastore-wide ones.
- **The datastore-wide store** never sees namespaced records. Keep bound records
  out of the datastore-wide key space altogether (their own table, or a key
  space swamp never writes): swamp itself writes keys such as `ns/…` there.
- **It needs no `capabilities().controlPlane: true`.** Leave that capability as
  it was: turning it on changes how existing v2 users' datastores behave.

`assertV3HostingConformance` checks this binding.

Sketches:

- **Create-only:** a conditional write. S3 `If-None-Match: *`; GCS
  `ifGenerationMatch=0`; insert on a unique key (a duplicate-key error means
  `false`); SQL `INSERT … ON CONFLICT DO NOTHING` and check the row count.
- **Overwrite:** an unconditional upsert.
- **List:** a prefix or range query on the indexed key, paged until done.

## Step 3: Chunk storage

`storage()` returns `contract: "storage/1"`. Chunks are immutable, keyed by a
namespace and the SHA-256 of their bytes. Swamp verifies every chunk it reads.

| Member             | Guarantee                                                                                        |
| ------------------ | ------------------------------------------------------------------------------------------------ |
| `capabilities()`   | `maxChunkBytes`, and `touch: true` exactly when `touch` is implemented                           |
| `put`              | stores the chunk whole, replacing any, setting `lastModified` to now; durable before it resolves |
| `get`              | the bytes, or `null` only when missing                                                           |
| `has`              | the subset of the hashes stored                                                                  |
| `touch` (optional) | refreshes `lastModified`; returns the hashes not found                                           |
| `list`             | every chunk in a namespace, with `lastModified`                                                  |
| `delete`           | removing a missing chunk succeeds                                                                |

Every method rejects when its signal aborts. Rules:

1. **Honest `maxChunkBytes`:** the largest chunk `put` stores in one atomic
   write. A put of exactly that size succeeds whole; a larger put rejects and is
   never skipped silently. Swamp splits bigger content by it. A bridged host (no
   `replicaTarget()`) declares at least 4 MiB (4194304): each replica file's
   record lists its chunks within one 64 KiB control-plane value, so smaller
   chunks can't cover a large database. Stores with small item limits (around
   400 KB, like DynamoDB) can't be bridged yet. Swamp refuses to replicate a
   file whose record would still pass 64 KiB, and leaves the write unconfirmed
   with that reason.
2. **Every namespace:** accept any namespace swamp passes, including the
   reserved `_replica` (the bridged replica's files), and never filter or
   special-case one. Namespaces are isolated: `list` of one never shows
   another's chunks.
3. **Implement `list` and `delete`:** v3 setup lists chunks, and collection
   deletes them.

## Step 4: Namespaces, the v2 probe and the lease flag

- **`listNamespaces(datastorePath)`:** the registered namespace slugs; `[]` when
  there are none. Setup refuses without it.
- **`registerNamespace(datastorePath, namespace, repoId)`:** claims a slug; a
  second claim by another `repoId` rejects. Keep the registry outside
  `_control/` (its own table or collection): `setup --format 3` refuses a
  control plane that already holds records.
- **`createSyncService(...).fetchContent(key)`:** `null` for a key the datastore
  doesn't hold. Without `holdsV2Data`, setup looks for v2 data by fetching
  `.datastore-index.json` and `_index/_meta.json` through it.
- **`holdsV2Data(datastorePath)`** (optional): whether the datastore this config
  names already holds v2 data. `datastore setup --format 3` refuses one that
  does ("it holds v2 data"), because v3 would hide that data. Implement it when
  the extension's v2 data isn't stored under those index keys, and scope it to
  exactly what the config names, as the v3 stores are.
- **`datastoreWideLease: true`:** the literal `true`. It promises namespaced
  push and pull never move `_control/writer/` or `_control/lineage/`. Keep the
  datastore-wide control plane apart from anything the sync service moves.

## Step 5: Errors swamp retries

Swamp retries a failed control-plane or storage write only when the thrown
error, or one in its `cause` chain (up to five deep), says so:

- **a numeric `status`** (or `httpStatusCode`, or `$metadata.httpStatusCode`) of
  `429` (rate limited) or `503` (unavailable);
- **or the message** contains `HTTP 429` or `HTTP 503`.

Map the backend's transient failures to these. A `putIfAbsent` that fails with
503 may have landed; swamp reads the key back before counting it as lost.

## Step 6: Conformance against a real store

Deno refuses a package published less than 24 hours ago by default. If the
release you need is that new, pass `--min-dep-age 0` to the test command alone
rather than changing `deno.json`.

Start a real instance of the backend (for example in a container) on a fresh
database or prefix. Then:

```ts
import {
  assertControlPlaneStoreConformance,
  assertV3HostingConformance,
} from "@swamp-club/swamp-testing";

Deno.test("v3 hosting", async () => {
  await assertV3HostingConformance({
    provider, // configured on the fresh store
    datastorePath: provider.resolveDatastorePath(repoDir),
    openSyncService: async () =>
      provider.createSyncService!(repoDir, await Deno.makeTempDir()),
  });
});
```

The bridged branch needs only `provider`, `datastorePath` and `openSyncService`.
Optional: `namespace`, `openNamespacedSyncFixture`,
`markNamespaceUpgradedFromSolo`, `setLastModified` and `concurrency`. A provider
that declares `replicaTarget()` also passes `bucket`, `writeObject`,
`deleteObject` and `objectExists` (the test's own bucket client); without them
that branch fails with "the replica target branch needs bucket, writeObject,
deleteObject and objectExists".

The suite says which branch it ran:

- **"bridged: replica target not declared"** checks:
  - `maxChunkBytes` of at least 4 MiB ("a bridged host's maxChunkBytes must be
    at least 4194304 (4 MiB); it declares N");
  - an exact-size put at `min(maxChunkBytes, 16 MiB)`, and a rejected one byte
    over when the declared value is at most 16 MiB;
  - a `_replica` round trip and its isolation;
  - 64 KiB values and 512-byte keys;
  - literal prefix listing;
  - plus the control-plane, storage, namespace and `fetchContent` checks.
- **"replica target declared"** also runs the replica-target and replica-path
  suites against the bucket.

Run it at least once with `openNamespacedSyncFixture` and
`markNamespaceUpgradedFromSolo`, and check the result's `namespacedPushSkipped`
is absent: that case is the proof of `datastoreWideLease`, and without those
options it's skipped and named there. For a backend whose namespaced push never
moves control-plane records, `markNamespaceUpgradedFromSolo` can do nothing.
With `holdsV2Data` declared, the same fixture lets the suite check it gives
`false` on the fresh datastore and `true` after a v2 push; without the fixture
the result names `holdsV2DataSkipped`.

Also run `assertControlPlaneStoreConformance` on the sync service's
`controlPlaneStore()`.

## Step 7: End-to-end check

In a new, empty directory outside the extension's repository (never run
`swamp init` inside it), on macOS or Linux:

```bash
swamp init
swamp extension source add <path to the extension repo>
swamp datastore setup extension <type> --format 3 --config '{…}' --json
swamp datastore status --json        # format: 3, healthy
```

Then run a behavior and read its data back from a fresh clone of the repository.
Afterwards, update any of the extension's own tools that list its storage
(maintenance or cleanup models), so they know the new tables or collections. A
refusal naming missing members lists what to add. Swamp applies no version floor
to an extension that isn't `@swamp/*`.

## Step 8: Migration (optional)

So users can move an existing v2 datastore on the backend with
`swamp datastore migrate-v3`. S3 and GCS extensions with `replicaTarget()` need
only `retain`; swamp derives the rest.

- **`migrationLocator(): { id, display }`:** the place, credential-free.
  - `id`: `/`-separated segments, widest first (a nested place's id has the
    outer one's as prefix).
  - `display`: what v2 readers see after the move, `<scheme>://<place>`.
    - The scheme is lowercase, 2–31 characters of `[a-z0-9+.-]`, starts with a
      letter, and isn't http, https, file, ftp, javascript or data.
    - The place is 1–400 characters of `A-Z a-z 0-9 . _ ~ = + , : % / -`.
  - Never use `@`, `?`, spaces or control characters in either; swamp refuses
    them at rehearse.
- **`migrationTargetConfig(to)`:** the whole config with only `to`'s keys (the
  user's `--to key=value`) changed. Throw an `Error` naming the accepted keys
  for any other.
- **`retain(ttlMs)` on the lock `createLock()` returns:** keeps the held lock
  past the process (at most 7 days) until finish or revert. Required for a
  bridged backend; prove it with `assertLockRetainConformance`.

MongoDB: `display` is
`mongodb://<host:port[,host:port]>/<database>/<tenant>/<namespace>`, and `--to`
takes `namespace=` (and optionally `tenantId=`, `database=`).

## Worked example: MongoDB

For an extension on MongoDB (a replica set), scoped like its v2 collections, per
tenant and namespace (`t_<tenant>_r_<namespace>_v3_*`):

- **Control plane:**
  - `_v3_control`, a collection of `{_id: key, data: Binary, updatedAt}`;
  - `putIfAbsent` is `insertOne`, with duplicate key `11000` meaning `false`;
  - `put` is `replaceOne` with `upsert: true`;
  - `list` is an anchored `_id` regex on the escaped prefix;
  - set `writeConcern: {w: "majority"}` and `readConcern: "majority"` on the
    collection;
  - the sync service's bound store keeps a namespace's records in a collection
    of their own, keyed `<namespace>/<key>`.
- **Storage:**
  - `_v3_storage`, a collection of
    `{_id: "<ns>/<sha256>", ns, sha, data: Binary, lastModified}` indexed on
    `{ns: 1, _id: 1}`;
  - `maxChunkBytes` is 15 MiB, so a chunk is one document and a put is atomic;
  - reject document-too-large (`10334`), never skip it.
- **Namespaces:** a separate collection of `{_id: slug, repoId}`, created with
  `insertOne`; duplicate key means claimed.
- **`fetchContent`:** read the path document, then its blob.
- **`holdsV2Data`:** `true` when the v2 `_paths` collection for that tenant and
  namespace has a live path (`deletedAt` null) or the blobs collection has any
  document.
- **Retryable errors:** map `NotWritablePrimary`, the `RetryableWriteError` and
  `TransientTransactionError` labels, `11600` and `11602` to `status: 503`, and
  throttling to `429`.
- **No `replicaTarget()` or `replicaPaths()`:** swamp ships the replica through
  `storage()` and the control plane.
