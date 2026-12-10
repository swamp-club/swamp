# Add v3 Support and the Control Plane to a Datastore Extension

Follow these steps when a user asks to "add v3 support", "support the control
plane" or "make my datastore host v3". Member signatures are in
[api.md](api.md); suite options are in [testing.md](testing.md).

## Contents

- [Step 0: Tell the user the limit first](#step-0-tell-the-user-the-limit-first)
- [Step 1: Inventory](#step-1-inventory)
- [Step 2: The control plane (every backend)](#step-2-the-control-plane-every-backend)
- [Step 3: v3 hosting members](#step-3-v3-hosting-members)
- [Step 4: Errors swamp retries](#step-4-errors-swamp-retries)
- [Step 5: Conformance suites](#step-5-conformance-suites)
- [Step 6: End-to-end check](#step-6-end-to-end-check)

## Step 0: Which backends can host v3

<!-- DRAFT (swamp-club#5654): pending the replication bridge contract, under
     which core ships the commit-log replica through the extension's storage()
     and replicaTarget() becomes optional. Rewrite this step and Step 3's
     replicaTarget/replicaPaths items against that contract. -->

Today, a v3 datastore's chunks, control-plane records and Litestream replica sit
under one prefix of an S3-compatible or GCS bucket, and replica credentials come
from the AWS SDK default chain or Google Application Default Credentials. A GCS
custom `apiEndpoint` can't be replicated, and v3 bucket datastores don't run on
Windows. Tell the user these up front.

## Step 1: Inventory

List what the extension already has, against these members:

| Member                                                         | Needed for                                  |
| -------------------------------------------------------------- | ------------------------------------------- |
| `createLock`, `createVerifier`, `resolveDatastorePath`         | every datastore                             |
| `createSyncService` with `fetchContent`, `controlPlaneStore()` | v2 sync; v3 setup's check for v2 data       |
| `controlPlaneStore().putIfAbsent`                              | workflow signal waits on this datastore     |
| `listNamespaces`, `registerNamespace`                          | namespaces; v3 setup needs `listNamespaces` |
| `datastoreControlPlaneStore()` returning a writable store      | v3 hosting (and a cheap format-marker read) |
| `datastoreWideLease: true`                                     | v3 hosting                                  |
| `storage()` (`storage/1`)                                      | v3 hosting                                  |
| `replicaTarget()`, `replicaPaths()`                            | v3 hosting                                  |

Swamp refuses to host v3 unless all five hosting members exist:
`datastoreWideLease`, `datastoreControlPlaneStore()`, `storage()`,
`replicaTarget()` and `replicaPaths()`. `datastore setup --format 3` also needs
`listNamespaces` and the sync service's `fetchContent`.

## Step 2: The control plane (every backend)

Swamp keeps serve and scheduler state (token secrets, schedules, waits, run
continuations, approvals) as small records under `_control/`.

1. **`controlPlaneStore()` on the sync service:** a `ControlPlaneStore` with
   keys under `_control/`, below the bound namespace.
   - `put` overwrites.
   - `get` returns `null` only when the record is missing.
   - `delete` of a missing key succeeds.
   - `list(prefix)` returns full keys.
   - `putIfAbsent` creates atomically: of concurrent creates of one key, exactly
     one returns `true`, and the winner's bytes read back in full straight
     after. Without `putIfAbsent`, swamp refuses workflows with
     `wait_for_signal`.
2. **`datastoreControlPlaneStore()`:** the same records at the datastore-wide
   `_control/`, binding no namespace and sharing no state with any sync service.
   Building it must be cheap: no sync service, no request until `get`, and `get`
   is one request with no credentials preflight. `get` returns `null` only for a
   missing record and rejects on every other failure, access denied included,
   and when its signal aborts. For v3, return the writable form: `put`,
   `putIfAbsent`, `delete` and `list`, all at the root.

How to get the guarantees on a backend:

- **Create-only put:** a conditional write. Examples: S3 `If-None-Match: *`, GCS
  `ifGenerationMatch=0`, a unique index on the key with insert (MongoDB:
  `insertOne` on `_id = key`, treating a duplicate-key error as `false`), or a
  SQL `INSERT … ON CONFLICT DO NOTHING` and checking the row count.
- **Overwrite:** an unconditional upsert.
- **List by prefix:** a prefix listing, paging until done; for a database, a
  range or prefix query on an indexed key.
- **Read your own writes:** a second handle sees a write as soon as it returns.
  Use the backend's strongly consistent read.

## Step 3: v3 hosting members

Every key lives under the datastore root `<prefix>`.

1. **`datastoreWideLease: true`:** the literal `true`. It promises that
   namespaced push and pull never move `_control/writer/` or
   `_control/lineage/`. Exclude both prefixes from any namespace move the sync
   service does.
2. **`storage()`:** returns `contract: "storage/1"`. Chunks are immutable, keyed
   by namespace (`_default` when unnamespaced) and SHA-256, at
   `<prefix>/_blobs/<namespace>/sha256/<first two hex>/<sha256>`.
   - `put` replaces and sets `lastModified`; a reader never sees a partial
     chunk.
   - `get` returns `null` only when the chunk is missing; `has` returns the
     present subset.
   - `list` streams every chunk with `lastModified`; `delete` is idempotent.
   - `touch` exists exactly when `capabilities().touch` is `true`.
   - `capabilities().maxChunkBytes` caps the chunk size (swamp cuts
     `min(16 MiB, maxChunkBytes)`).
   - Every method rejects on an aborted signal.
   - Implement `list` and `delete`: v3 setup lists chunks and chunk collection
     deletes them.
3. **`replicaTarget()`:**
   `{type: "s3", bucket, prefix, region?, endpoint?,
   forcePathStyle?}` or
   `{type: "gcs", bucket, prefix}`.
   - `prefix` is the datastore root `storage()` and
     `datastoreControlPlaneStore()` write under, with no leading or trailing
     slash.
   - No credentials, no other fields.
   - Throw, with a message free of config values and secrets, when Litestream
     can't reach the backend.
4. **`replicaPaths()`:** `list(signal)` returns the fence directories under
   `<prefix>/_litestream/`. `removePath(fence, signal)` deletes everything under
   exactly that fence, paging; it succeeds when nothing is there, and refuses
   anything but 12 digits from `000000000001`, deleting nothing.
5. **`listNamespaces(datastorePath)`:** registered namespace slugs, `[]` when
   none. **`registerNamespace`** rejects a slug another `repoId` holds.
6. **`createSyncService(...).fetchContent(key)`:** returns `null` for a key the
   datastore doesn't hold. Setup uses it to look for v2 data.

## Step 4: Errors swamp retries

Swamp retries a failed chunk or control-plane write only when the error, or an
error in its `cause` chain (up to five deep), says so:

- **a numeric `status`, `httpStatusCode` or `$metadata.httpStatusCode`:** `429`
  means rate limited, `503` means unavailable;
- **or the message:** `HTTP 429` or `HTTP 503`.

Map the backend's transient failures (throttling, failover) to one of these. A
`putIfAbsent` that fails with 503 may still have landed: swamp reads the key
back and counts it as created when the bytes match.

## Step 5: Conformance suites

From `@swamp-club/swamp-testing` (0.5.0 or later). Run them against a fresh,
empty bucket prefix:

```ts
import {
  assertControlPlaneStoreConformance,
  assertV3HostingConformance,
} from "@swamp-club/swamp-testing";

Deno.test("control-plane store", async () => {
  await assertControlPlaneStoreConformance(() =>
    createSyncService().controlPlaneStore()
  );
});

Deno.test("v3 hosting", async () => {
  await assertV3HostingConformance({
    provider, // configured on the empty prefix
    datastorePath: provider.resolveDatastorePath(repoDir),
    bucket: config.bucket,
    openSyncService: async () =>
      provider.createSyncService!(repoDir, await Deno.makeTempDir()),
    writeObject,
    deleteObject,
    objectExists, // the test's own bucket client
  });
});
```

`assertV3HostingConformance` checks that every hosting member is declared, and
runs the writable control-plane, storage (with nothing unsupported), replica
target and replica path suites. It also checks `listNamespaces`,
`registerNamespace` and `fetchContent`. It doesn't run Litestream.

For the control plane alone (Step 2), run `assertControlPlaneStoreConformance`
and, with `datastoreControlPlaneStore()`,
`assertDatastoreControlPlaneStoreConformance`.

## Step 6: End-to-end check

In a scratch repository with no data, with the backend's credentials in the AWS
or Google default chain:

```bash
swamp datastore setup extension <type> --format 3 --config '{…}' --json
swamp datastore status --json        # format: 3, healthy
```

Then write and read a few records (run a behavior, `swamp data list`). A refusal
naming missing members lists what to add. For an extension that isn't
`@swamp/*`, swamp applies no version floor; the member check still runs.
