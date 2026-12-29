# @swamp-club/swamp-testing

Test utilities for [swamp](https://github.com/swamp-club/swamp) extensions.
Provides test factories for all extension types — models, vaults, datastores,
and reports — for unit testing without real infrastructure.

## Installation

```bash
deno add jsr:@swamp-club/swamp-testing
```

Or add to your `deno.json` imports:

```json
{
  "imports": {
    "@swamp-club/swamp-testing": "jsr:@swamp-club/swamp-testing"
  }
}
```

## Usage

```typescript
import { createModelTestContext } from "@swamp-club/swamp-testing";
import { assertEquals } from "@std/assert";
import { model } from "./my_model.ts";

Deno.test("run method writes expected resource", async () => {
  const { context, getWrittenResources } = createModelTestContext({
    globalArgs: { message: "hello" },
  });

  await model.methods.run.execute({}, context);

  const resources = getWrittenResources();
  assertEquals(resources.length, 1);
  assertEquals(resources[0].data.message, "HELLO");
});
```

## `createModelTestContext` Options

| Option            | Default             | Description                                           |
| ----------------- | ------------------- | ----------------------------------------------------- |
| `globalArgs`      | `{}`                | Global arguments passed to the execute function       |
| `definition`      | auto-generated      | Definition metadata (`name`, `id`, `version`, `tags`) |
| `methodName`      | `"run"`             | Name of the method being executed                     |
| `repoDir`         | `"/tmp/swamp-test"` | Repository directory path                             |
| `signal`          | never-aborted       | Abort signal for cancellation testing                 |
| `storedResources` | `{}`                | Pre-seed data for `readResource` calls                |
| `onEvent`         | captures only       | Optional callback for domain events                   |

`globalArgs` accepts any object type, including an interface, and
`context.globalArgs` comes back as that type, so the context passes to an
`execute` typed with the same global arguments.

## CEL Evaluation in Tests

`createModelTestContext` provides `ctx.createCelEnvironment()` — a working
cel-js Environment seeded with the same baseline registrations as production.
Extensions that use CEL evaluation in their `execute` methods can be unit-tested
with no extra setup. See the
[Custom CEL Evaluation section in the model API
reference](https://github.com/swamp-club/swamp/blob/main/.claude/skills/swamp-extension/references/model/api.md#custom-cel-evaluation)
for usage patterns.

## Inspection Helpers

The return value includes helpers to inspect what happened during execution:

```typescript
const {
  context, // MethodContext to pass to execute()
  getWrittenResources, // Returns Array<{ specName, name, data, handle }>
  getWrittenFiles, // Returns Array<{ specName, name, content, text?, handle }>
  getLogs, // Returns Array<{ level, message, args }>
  getLogsByLevel, // (level) => filtered log entries
  getEvents, // Returns Array<{ type, ...fields }>
} = createModelTestContext();
```

`getWrittenFiles()` entries hold the written bytes in `content` (a
`Uint8Array`). Files written with `writeText`, or with `writeLine` and then
`finalize`, also carry the string in `text`; for `writeAll` and `writeStream`,
decode `content` with `new TextDecoder().decode(content)`.

## Testing CRUD Lifecycle Models

Seed stored resources to test methods that read existing state:

```typescript
Deno.test("sync refreshes state", async () => {
  const { context, getWrittenResources } = createModelTestContext({
    storedResources: {
      "main": { instanceId: "i-abc123", status: "running" },
    },
  });

  await model.methods.sync.execute({}, context);

  const resources = getWrittenResources();
  assertEquals(resources[0].data.instanceId, "i-abc123");
});
```

## Injectable Client Pattern

For models that call external APIs, accept an optional client parameter so tests
can pass a stub:

```typescript
// In your model
execute: (async (args, context) => {
  const s3 = args._s3Client ??
    new S3Client({ region: context.globalArgs.region });
  // ...
});

// In your test
const mockClient = { send: () => Promise.resolve({ Bucket: "test" }) };
await model.methods.create.execute({ _s3Client: mockClient }, context);
```

## `createVaultTestContext`

In-memory `VaultProvider` for testing code that reads/writes secrets.

```typescript
import { createVaultTestContext } from "@swamp-club/swamp-testing";

Deno.test("reads API key from vault", async () => {
  const { vault, getOperations } = createVaultTestContext({
    secrets: { "api-key": "sk-test-123" },
  });

  const key = await vault.get("api-key");
  assertEquals(key, "sk-test-123");
  assertEquals(getOperations().length, 1);
});
```

| Option             | Default        | Description                                     |
| ------------------ | -------------- | ----------------------------------------------- |
| `name`             | `"test-vault"` | Vault provider name                             |
| `secrets`          | `{}`           | Pre-seed secrets for `get()` calls              |
| `throwOnMissing`   | `true`         | Reject on missing keys vs return `""`           |
| `withAnnotations`  | `false`        | Also implement `VaultAnnotationProvider`        |
| `withExistence`    | `false`        | Also implement `has()` (needs `throwOnMissing`) |
| `unauthorizedKeys` | `[]`           | Keys `get()` and `has()` reject alike           |

With `withExistence`, `getOperationsByMethod("get")` and
`getOperationsByMethod("has")` count value reads and existence checks
separately.

A missing key rejects with `SecretNotFoundError`, whose `code` is
`"secret_not_found"`. A real vault provider throws the same error from `get()`
when a key does not exist, and only then; `assertVaultConformance` checks it.
Code that reads secrets checks for it with `isSecretNotFoundError(err)`, which
matches the `code`, so it works whichever bundle constructed the error. Like
swamp, it reads only the error's own `code`, never a `cause`: throw the error
itself, not one wrapped inside another.

Upgrading from 0.3: a provider whose `get()` rejects a missing key with a plain
`Error` now fails `assertVaultConformance`. Throw `SecretNotFoundError` there,
and only there.

## `createDatastoreTestContext`

In-memory `DatastoreProvider` with fake locking, health checks, and sync.

```typescript
import { createDatastoreTestContext } from "@swamp-club/swamp-testing";

Deno.test("lock acquire and release", async () => {
  const { provider, isLockHeld } = createDatastoreTestContext();
  const lock = provider.createLock("/ds");

  await lock.acquire();
  assertEquals(isLockHeld(), true);
  await lock.release();
  assertEquals(isLockHeld(), false);
});
```

| Option             | Default                       | Description                      |
| ------------------ | ----------------------------- | -------------------------------- |
| `datastorePath`    | `"/tmp/swamp-test-datastore"` | Path from `resolveDatastorePath` |
| `cachePath`        | `undefined`                   | Path from `resolveCachePath`     |
| `healthResult`     | healthy                       | Override health check result     |
| `lockAcquireFails` | `false`                       | Make lock acquire reject         |
| `withSyncService`  | `false`                       | Enable `createSyncService`       |

## `createInMemoryRemote`

> **Experimental.** The defaults track the current extension releases and will
> change with them and during the datastore rework.

An in-memory remote datastore shared by several simulated machines. Each
`connect(cacheDir)` returns a sync service bound to that cache directory, with
two-phase push. By default it behaves like `@swamp/s3-datastore` and
`@swamp/gcs-datastore` 2026.10.06.1 through 2026.10.20.2, gaps included, except
where it models the fix of swamp-club#3860: a push or commit clears only the
marks it handled, and an entry that vanishes mid-walk is skipped. Otherwise:

- a bare `markDirty()` makes the next push a full walk that deletes nothing;
- a write that was never marked is never pushed;
- pulls overwrite locally dirty files, and keep a pending push for the next push
  to send;
- a pull, push or `preparePush` removes the local copy of a file a peer deleted,
  unless it changed or is marked since the last sync, or no committed file is
  left in scope; a pull leaves these removals out of its count;
- a service keeps the namespace of its first pull or push, and rejects a later
  one with a different namespace.

Each mark gives its path a new generation, even when the path is already marked.
A push or `preparePush` snapshots the marks when it starts and walks only those;
success removes only the snapshot's paths whose generation is unchanged, and
clears the bulk flag only when no bulk mark came after the snapshot.

The source header cites the extension code behind each behaviour, checked at
swamp-extensions 7c0b1eacf. Released behaviour is available as `semantics`
values:

| Constant                         | Models                    | Differs from the default                                                                                        |
| -------------------------------- | ------------------------- | --------------------------------------------------------------------------------------------------------------- |
| `EXTENSION_SEMANTICS`            | the swamp-club#3860 fix   | the default                                                                                                     |
| `EXTENSION_2026_10_20_SEMANTICS` | 2026.10.06.1–2026.10.20.2 | a push or commit clears every mark, later ones included; a vanished entry deletes its marked directory remotely |
| `EXTENSION_2026_10_01_SEMANTICS` | 2026.10.01.1              | also: removes no peer deletes                                                                                   |
| `LEGACY_EXTENSION_SEMANTICS`     | 2026.09.24.1 and earlier  | also: a pull of a remote that moved drops a pending push                                                        |

Each service also has `fetchContent(relPath)`, which returns the committed bytes
of one file, or `null`, and touches neither the cache nor its dirty state. Pass
`{ fetchContent: false }` to `connect` for a service without the method.
`clearDirty(relPaths)` drops the marks whose keys equal `relPaths`, keeping a
parent's or child's mark and the bulk flag; no released S3 or GCS extension has
it yet, so pass `{ clearDirty: false }` to model one without it.
`repairUnpushedFiles(options)` reports cache files the remote never received,
and local versions it lacks, against what the cache last synced, and without
`dryRun` uploads the unpushed ones, leaving dirty state alone. Every pull and
committed push records a key it drops from the last-synced index while the cache
keeps a file there, and the repair reports that file as `peerDeleted` rather
than uploading it. It compares bytes, so `exact` changes nothing and `unknown`
is always 0. Pass `{ repairUnpushedFiles: false }` to `connect` for a service
without it. On the remote, `monolithIndex: true` makes it reject as a v1 index
does, `conditionalCreate: false` makes a real run reject as an endpoint without
create-only writes does, and `storeObject(key, bytes)` leaves an object no index
lists, as an upload whose commit never ran would.

```typescript
import { createInMemoryRemote } from "@swamp-club/swamp-testing";

Deno.test("a marked file reaches another machine", async () => {
  const remote = createInMemoryRemote();
  const alice = remote.connect(aliceCache, { instance: "alice" });
  const bob = remote.connect(bobCache, { instance: "bob" });

  await Deno.writeTextFile(`${aliceCache}/note`, "hi");
  await alice.markDirty({ relPath: "note" });
  await alice.pushChanged();
  await bob.pullChanged();

  assertEquals(await Deno.readTextFile(`${bobCache}/note`), "hi");
});
```

| Option          | Default                  | Description                                                                                                                              |
| --------------- | ------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `semantics`     | `EXTENSION_SEMANTICS`    | `pullDeletes`, `bulkDisablesDeletes`, `pullClearsPendingPush`, `removesPeerDeletes`, `commitClearsLaterMarks`, `vanishedEntryDeletesDir` |
| `dirtyPathsCap` | `2000`                   | Marked paths kept before overflowing to bulk                                                                                             |
| `capabilities`  | `{ twoPhaseSync: true }` | What every connected service advertises                                                                                                  |

The remote also offers:

- `files()`: the committed content;
- `failNext(op, error?, { afterUploads?, instance? })`;
- `offline(boolean)`;
- `ops()`: an ordered `{ instance, op, paths, deleted, removed? }` log, where
  `removed` lists the local copies a push or prepare removed because a peer
  deleted them;
- `resetSidecar(cacheDir)`;
- `pendingPush(cacheDir)`: what the next push from that cache would send, as
  `{ uploads, deletes, marked, bulk }`, read with no side effects (no upload, no
  op recorded, no injected failure consumed, works offline). A clean cache
  reports no uploads or deletes; `bulk` shows the next push is a full walk that
  ignores `marked`.
- `seedControlPlane(key, data, { namespace? })` and `controlPlaneRecords()`,
  with `createInMemoryRemote({ controlPlane: true })`: plant a control-plane
  record without recording an op, and read every record by its full remote key.

With `controlPlane: true`, each service also has a `controlPlaneStore()` and
advertises `controlPlane`. Records live under `_control/<key>`, or
`<namespace>/_control/<key>` once the service has bound a namespace; a service
that has not pulled or pushed binds none on its first control-plane call, as the
S3 and GCS extensions do. Writes are logged as `controlPlane` ops.

With `storage: true`, the remote also has a `storage()` returning `storage/1`
chunk storage shared by every handle. Backdate a chunk with
`setChunkLastModified(ns, sha256, date)`. Chunks are kept apart from files and
the control plane, are not logged as ops, and ignore `offline` and `failNext`.

With `mutationRateLimit: { intervalMs, provider?, now? }`, a write to an object
written less than `intervalMs` before is refused. This applies to control-plane
`put`, `putIfAbsent` (when it would create) and `delete`, and to chunk `put` and
`touch`. GCS refuses more than about one write a second per object, so a
mutation rate limit shows an object rewritten that often.

- The refusal is an `InMemoryRateLimitError` shaped like the extensions' errors:
  by default GCS's HTTP 429 `rateLimitExceeded` (`name` `GcsOperationError`),
  and with `provider: "s3"` an HTTP 503 `SlowDown` (`S3OperationError`). Both
  carry `httpStatusCode` and `code`.
- A refused write changes nothing. A `touch` of several chunks keeps the touches
  made before the refused chunk, as a bucket's per-object writes do.
- `mutations()` lists every write attempted, as `{ key, at, refused }`.

Not modelled: namespace prefixes, lazy hydration, `previewPush`, Windows
drive-letter joins, the gap between `preparePush` deleting objects and
`commitPush` publishing the index, and the extensions' cached or fallback index
reads, which remove no peer deletes.

## `createRecordingSyncService`

A sync service that records calls and does nothing else. Pull and push resolve
to 0.

```typescript
import { createRecordingSyncService } from "@swamp-club/swamp-testing";

const { service, marks, events } = createRecordingSyncService();
await service.markDirty({ relPath: "data/a" });
await service.markDirty();
assertEquals(marks, ["data/a", undefined]);
```

## Datastore conformance suites

Plain async functions that reject with an assertion error when an implementation
breaks the contract; call them from your own `Deno.test`.

| Suite                                                 | Checks                                                          |
| ----------------------------------------------------- | --------------------------------------------------------------- |
| `assertDatastoreExportConformance`                    | The `datastore` export's shape and config schema                |
| `assertLockConformance`                               | Acquire, release, `withLock`, inspect and force-release         |
| `assertLockTimeoutConformance`                        | A contended acquire times out with a `LOCK_TIMEOUT` code        |
| `assertVerifierConformance`                           | The health check result shape                                   |
| `assertSyncServiceConformance`                        | The sync service's methods and `capabilities()` shape           |
| `assertSyncServiceRoundTripConformance`               | Sync behaviour between two caches on one backend                |
| `assertControlPlaneStoreConformance`                  | A `controlPlaneStore()`: round-trip, list, atomic create        |
| `assertWritableDatastoreControlPlaneStoreConformance` | A writable `datastoreControlPlaneStore()` at the datastore root |
| `assertStorageConformance`                            | A `storage()`: the `storage/1` chunk contract                   |
| `assertReplicaTargetConformance`                      | A `replicaTarget()`: valid, credential-free, at the root        |
| `assertReplicaPathConformance`                        | A `replicaPaths()`: one fence removed, nothing else touched     |

### `assertControlPlaneStoreConformance`

For a sync service that advertises `controlPlane`. Pass a function that opens
the store; it is called several times and each handle must reach the same
records, as two swamp processes on one datastore do.

```typescript
Deno.test("control-plane store conformance", async () => {
  await assertControlPlaneStoreConformance(() =>
    createSyncService().controlPlaneStore()
  );
});
```

`putIfAbsent` is optional on the interface but required here by default: swamp
refuses to start a workflow with a `wait_for_signal` step on a datastore whose
store lacks it, or whose create is not atomic. Pass
`{ requirePutIfAbsent: false }` to check a store without it.
`createInMemoryControlPlaneStore()` is a conforming store for tests of your own.

### `assertWritableDatastoreControlPlaneStoreConformance`

For a provider whose `datastoreControlPlaneStore()` returns a
`WritableDatastoreControlPlaneStore`, as a v3-capable datastore must: the v3
writer lease keeps its records (`_control/writer/`) there, at the datastore root
whatever namespace a checkout syncs. It runs the control-plane store checks and
the read-only datastore-wide checks, then checks that writes stay at the root
and that a `writer/` record and a `lineage/` record survive a namespaced push.
That last case needs `openNamespacedSyncFixture` (a fresh service and its cache
directory) and `markNamespaceUpgradedFromSolo`, which puts the backend in the
state where a namespaced push moves root `_control/` records into the namespace:
for the S3 and GCS extensions, a legacy
`<prefix>/<namespace>/.datastore-index.json` existing. A push into a fresh
namespace never triggers that move, so without both the case is skipped rather
than passing without checking anything. Check `namespacedPushSkipped` in the
result to make sure it ran. The move takes every root `_control/` record, so the
case also skips when the root holds any record the suite did not write: run it
against an empty bucket or prefix, never one a swamp uses. It syncs a fresh
namespace of its own and leaves that namespace's index and the legacy index
behind, and can leave its one data file.

Swamp binds the v3 writer lease only to a provider that declares
`datastoreWideLease: true`; the store's shape is not enough. Declare it only in
a release whose namespaced push leaves `_control/writer/` and
`_control/lineage/` at the root, and assert in that release's test that the
namespaced-push case ran, as below.

```typescript
Deno.test("writable datastore-wide control-plane store conformance", async () => {
  const openSyncFixture = async () => {
    const cacheDir = await Deno.makeTempDir();
    return {
      service: provider.createSyncService!(repoDir, cacheDir),
      cacheDir,
    };
  };
  const result = await assertWritableDatastoreControlPlaneStoreConformance({
    openDatastoreStore: () =>
      provider
        .datastoreControlPlaneStore!() as WritableDatastoreControlPlaneStore,
    openSyncService: async () => (await openSyncFixture()).service,
    openNamespacedSyncFixture: openSyncFixture,
    markNamespaceUpgradedFromSolo: (namespace) =>
      putObject(
        `${prefix}/${namespace}/.datastore-index.json`,
        // An empty legacy (v1) index; the extensions parse it.
        JSON.stringify({
          version: 1,
          lastPulled: new Date().toISOString(),
          entries: {},
        }),
      ),
  });
  // The provider declares datastoreWideLease, so the case must have run.
  assertEquals(result.namespacedPushSkipped, undefined);
});
```

### `assertStorageConformance`

For a provider that implements `storage()`, the content storage of a v3
datastore, which hosting v3 requires. Pass a function that opens the storage;
each handle must reach the same chunks.

```typescript
Deno.test("storage/1 conformance", async () => {
  await assertStorageConformance(() => provider.storage!(), {
    setLastModified: (ns, sha256, date) => backdate(ns, sha256, date),
  });
});
```

`setLastModified` is optional: without it the checks that `touch` and `put`
refresh `lastModified` are skipped. `createInMemoryRemote({ storage: true })`
provides a conforming storage, with `setChunkLastModified` as the hook.

A storage that cannot offer part of `storage/1` names it in `unsupported`, with
the reason as a non-empty string, and those checks are skipped instead:

```typescript
await assertStorageConformance(() => openBoundStorage(), {
  namespace: "team",
  unsupported: {
    list: "the API has no list route",
    delete: "the API has no delete route",
    namespaces: "the API serves one namespace",
  },
});
```

An unsupported `list` or `delete` must reject. Without `delete` the suite cannot
clean up, so the chunks it wrote stay behind. Without `namespaces` the isolation
checks (including `_default`) are skipped and `namespace` names the one
namespace the main checks use; with `namespace` the suite's chunk contents are
unique to the run. `has`, `get`, `put`, concurrency and visibility are always
checked.

### `assertReplicaTargetConformance`

For a provider that implements `replicaTarget()`, which says where a v3
datastore's Litestream replica lives; hosting v3 requires it. It checks that the
target is one swamp accepts: its type's fields only, so no credentials; a
bucket; a `prefix` with no leading, trailing or repeated `/` and no `.` or `..`
segment; an http or https `endpoint` with no userinfo, query or fragment. It
checks the target names `bucket`, and that its `prefix` is the datastore root: a
control-plane record the suite writes must exist at `<prefix>/_control/<key>`
and a chunk at `<prefix>/_blobs/<namespace>/sha256/<xx>/<sha256>`.
`objectExists` answers for a full key in the bucket, read with the test's own
client.

```typescript
Deno.test("replica target conformance", async () => {
  await assertReplicaTargetConformance({
    replicaTarget: () => provider.replicaTarget!(),
    bucket: config.bucket,
    openStorage: () => provider.storage!(),
    openDatastoreStore: () =>
      provider
        .datastoreControlPlaneStore!() as WritableDatastoreControlPlaneStore,
    objectExists: (key) => headObject(config.bucket, key),
  });
});
```

`replicaTargetProblem(value)` returns swamp's reason for refusing a target, or
`undefined`.
`createInMemoryRemote({ controlPlane: true, storage: true,
replicaTarget })`
returns `replicaTarget` as given, unchecked, and provides `objectExists`; it
writes at the bucket root, so its matching prefix is `""`.

### `assertReplicaPathConformance`

For a provider that implements `replicaPaths()`, which lists and removes the
Litestream lineage paths under the replica target's `<prefix>/_litestream/`;
hosting v3 requires it. The suite writes objects under two fences of its own,
one under a directory whose name starts with the first fence, and one
`storage/1` chunk. It checks that `list` returns both fences as names without a
slash; that `removePath` deletes every object under exactly one fence and leaves
the other fence, the look-alike and the chunk; that removing it again succeeds;
and that malformed fences (empty, short, long, non-digit, all zeros, with a
slash or `..`) are refused without deleting anything. It removes what it wrote.
`writeObject`, `deleteObject` and `objectExists` act on full keys in the bucket
with the test's own client. Raise `objectsPerFence` (default 3) above the
backend's listing page size to check that `removePath` pages.

```typescript
Deno.test("replica path conformance", async () => {
  await assertReplicaPathConformance({
    replicaTarget: () => provider.replicaTarget!(),
    openReplicaPaths: () => provider.replicaPaths!(),
    openStorage: () => provider.storage!(),
    writeObject: (key, bytes) => putObject(config.bucket, key, bytes),
    deleteObject: (key) => deleteObject(config.bucket, key),
    objectExists: (key) => headObject(config.bucket, key),
  });
});
```

`replicaPathFenceProblem(value)` returns swamp's reason for refusing a fence, or
`undefined`. `createInMemoryRemote({ replicaPaths: true })` provides a
conforming `replicaPaths()` over the objects under `_litestream/`, with
`putReplicaObject` and `deleteReplicaObject` to write and delete one as
Litestream would; its `removePath` deletes two objects per listing page.

### `assertV3HostingConformance`

Checks that a provider can host a v3 datastore: everything swamp requires of it
together, on one fresh, scratch datastore, against a real store, never a mock.
It checks that the provider declares `datastoreWideLease` as the literal `true`,
`datastoreControlPlaneStore()`, `storage()` and `listNamespaces()`, and either
both `replicaTarget()` and `replicaPaths()` or neither, naming every missing one
at once. While the datastore is fresh, it checks that `listNamespaces` lists
none (or only `namespace` when given) and, with `registerNamespace`, lists a
registered namespace and refuses a second claim of it, and that the sync
service's `fetchContent` gives `null` for a key the datastore does not hold. It
then runs `assertWritableDatastoreControlPlaneStoreConformance` (under
`namespace` when given) and `assertStorageConformance` with nothing declared
unsupported. A backend that only syncs registered namespaces registers one and
passes it as `namespace`. It resolves with the branch it ran:

- **`"replica target declared"`**: Litestream writes the store directly (S3,
  GCS). It runs `assertReplicaTargetConformance` and
  `assertReplicaPathConformance`, which need `bucket`, `writeObject`,
  `deleteObject` and `objectExists`; without them it fails with "the replica
  target branch needs bucket, writeObject, deleteObject and objectExists".
- **`"bridged: replica target not declared"`**: swamp ships the v3 replica
  through `storage()` and the control-plane store. It checks that
  `maxChunkBytes` is at least 4 MiB (a replica file's record names every chunk
  within a 64 KiB value, so item-limited stores are not supported yet), that a
  chunk of exactly `maxChunkBytes` stores whole and one byte more is refused,
  that the reserved `_replica` namespace round-trips and stays out of other
  namespaces' `list`, that a 64 KiB control-plane record and a 512-byte key
  round-trip, and that `list(prefix)` matches literal characters.

The result's `namespacedPushSkipped` names why the namespaced-push case, which
proves `datastoreWideLease`, did not run; run it at least once by passing
`openNamespacedSyncFixture` and `markNamespaceUpgradedFromSolo`. It does not
check that Litestream replicates. Durability (writes acknowledged only once a
majority holds them, on a replicated store) cannot be checked by any suite; see
`WritableDatastoreControlPlaneStore`.

```typescript
// a bridged datastore: no replicaTarget() or replicaPaths()
Deno.test("v3 hosting conformance", async () => {
  const result = await assertV3HostingConformance({
    provider,
    datastorePath: provider.resolveDatastorePath(repoDir),
    openSyncService: () =>
      provider.createSyncService!(repoDir, freshCacheDir()),
  });
  assertEquals(result.branch, "bridged: replica target not declared");
});
```

### Write failures swamp retries

Swamp retries a failed `put`, `putIfAbsent` or `delete` on the control-plane
store, and a failed `put`, `delete` or `touch` on `storage()`, when the error,
or any error in its `cause` chain up to five deep, carries a numeric `status` of
`429` (rate limited) or `503` (unavailable), beside the AWS and Google SDK
shapes. A `putIfAbsent` that failed with `503` may have landed, so swamp reads
the key back before counting it as lost. Any other failure is not retried. A
backend without HTTP statuses maps its transient failures to these two. The
shape is `DatastoreWriteErrorShape`.

### `assertSyncServiceRoundTripConformance`

Holds a `DatastoreSyncService` to the `markDirty` contract, delete propagation
and two-phase push. The factory returns two services bound to two different
cache directories on **one** fresh backend, plus a cleanup. The suite calls it
once per case, pulls on both caches, then runs:

| Case                                  | Asserts                                                                                                                                                                                          |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `round-trip`                          | A path-marked file pushed by `first` pulls on `second` with identical bytes                                                                                                                      |
| `push-deletes`                        | A marked path that is absent on disk deletes the remote file                                                                                                                                     |
| `pull-deletes`                        | A pull removes a local file the remote deleted                                                                                                                                                   |
| `bulk-mark`                           | A bare `markDirty()` pushes every changed file                                                                                                                                                   |
| `failed-push-retry`                   | A failed push leaves the path dirty, and the next push uploads it                                                                                                                                |
| `two-phase`                           | `preparePush` publishes nothing and keeps dirty; `commitPush` publishes and clears                                                                                                               |
| `pull-nothing-new`                    | A pull with nothing new returns 0 or void and leaves bytes and mtimes alone                                                                                                                      |
| `forward-slash-paths`                 | A forward-slash `relPath` lands at the native path                                                                                                                                               |
| `fetch-content`                       | `fetchContent` returns the remote's bytes or `null`, rejects a `..` or absolute path, and leaves the cache and a pending push alone                                                              |
| `fetch-content-error`                 | A `fetchContent` that cannot read the remote rejects, never resolving to `null`                                                                                                                  |
| `fetch-content-namespace`             | A cache-relative path that starts with the namespace is read without the namespace being added again                                                                                             |
| `mark-between-prepare-and-commit`     | A path marked after `preparePush` stays dirty through `commitPush`, and the next push sends it                                                                                                   |
| `remark-between-prepare-and-commit`   | A prepared path marked and rewritten before `commitPush` stays dirty, and the next push sends its new bytes                                                                                      |
| `bulk-between-prepare-and-commit`     | A bare `markDirty()` after `preparePush` stays set through `commitPush`, and the next push sends a later write                                                                                   |
| `vanish-during-walk`                  | A marked directory holding an entry the push cannot stat (a dangling symlink) still pushes its changes and deletes none of its other files remotely                                              |
| `clear-dirty`                         | A directory mark `clearDirty` dropped makes the next push delete and send nothing, and a mark made after it is still pushed                                                                      |
| `repair-unpushed`                     | A file written into the cache without a mark is reported by a `repairUnpushedFiles` dry run and uploaded by a real run                                                                           |
| `repair-unpushed-keeps-pending`       | A recorded delete is reported as pending, survives `repairUnpushedFiles`, and is applied by the next push                                                                                        |
| `repair-unpushed-keeps-fingerprint`   | After a real `repairUnpushedFiles`, the next pull still receives a peer's commit made before it                                                                                                  |
| `repair-unpushed-classifies`          | A local edit is `locallyModified`, a stale copy is not, a peer's change is `remoteMovedOn`, a peer's delete is neither reported nor brought back, and a real run uploads none of them            |
| `repair-unpushed-peer-deleted`        | An edited copy a pull kept after a peer deleted its key is `peerDeleted`, never unpushed, and is never uploaded                                                                                  |
| `repair-unpushed-already-present`     | A local file whose key a peer pushed with other bytes is `alreadyPresent`, and the peer's bytes stay                                                                                             |
| `read-only-methods-make-no-writes`    | `readRemoteIndex`, `fetchContent` on every entry, `localSyncState` and `isInternalPath` make no remote write                                                                                     |
| `remote-index-matches-push`           | Each pushed file has an entry with its size and sha256, and an object with its size and a version; an offered `md5` is the bytes' MD5                                                            |
| `remote-index-reports-missing-object` | An entry whose object was removed out of band reports no object, and the other entries keep theirs                                                                                               |
| `local-sync-state-dirty`              | A marked, unpushed write reports `dirty`, and the cache reports clean after its push                                                                                                             |
| `local-sync-state-file-record`        | A pulled file's record equals its own stat, and its `readVersion` is the listed object's version                                                                                                 |
| `local-sync-state-writes-nothing`     | `localSyncState` and `isInternalPath` create, rewrite and remove no cache file (paths, bytes, mtime and inode)                                                                                   |
| `internal-paths`                      | Pushed data is not internal, and every other file the sync created in the cache is                                                                                                               |
| `remote-index-version-changes`        | Rewriting a key changes its listed version, and the version an older download read no longer matches                                                                                             |
| `remote-index-reads-the-listing`      | An object replaced behind the index shows its new size, version and md5: they come from the listing, not the index                                                                               |
| `local-sync-state-persists`           | A new service on the same cache reads the same download records                                                                                                                                  |
| `remote-index-object-keys-namespaced` | A moved namespace's object is fetched by its key with the namespace option, and a root-key object by its root key without it                                                                     |
| `control-plane-read-scopes`           | A solo `readControlPlane` returns the root plane's keys and bytes and no candidates; a namespaced one returns the namespace's keys, never root keys as its own                                   |
| `control-plane-read-never-binds`      | On a fresh service, reading one namespace's plane leaves a pull of another namespace free to run                                                                                                 |
| `control-plane-read-makes-no-writes`  | `readControlPlane` writes nothing to the remote or the cache                                                                                                                                     |
| `control-plane-read-skips`            | Keys under `skipPrefixes` are neither read nor listed as candidates                                                                                                                              |
| `control-plane-versions-move`         | A rewritten control-plane key reads with a new version                                                                                                                                           |
| `control-plane-candidates-not-merged` | Root candidates are listed apart from the namespace's own keys, datastore-wide keys in neither; when any are listed, the root key a move would carry is among them, with the root object's bytes |
| `index-versions-move`                 | When `readRemoteIndex` offers `indexVersions`, every version is non-empty and a push moves at least one                                                                                          |

The suite marks before it writes or deletes, as swamp core does. Counts may
resolve to `void` everywhere.

Some cases are skipped rather than failed, and returned in `result.skipped` with
a reason:

- `pull-deletes` unless `expectPullDeletes: true`, because S3 and GCS pulls do
  not remove every local file the remote deleted;
- `failed-push-retry` when the fixture has no `failNextPush`, a hook that makes
  the next `first.service.pushChanged()` fail with a transport error;
- every `fetch-content` case when `second.service` has no `fetchContent`;
- `fetch-content-error` when the fixture has no `failNextFetch`, a hook that
  makes the next `second.service.fetchContent()` fail with a transport error;
- `fetch-content-namespace` unless the fixture sets `namespace` to a namespace
  both services can sync. That case passes the namespace to every call it makes,
  its warm-up pulls included, because the S3 and GCS services keep the namespace
  of their first pull. It has only been run against `createInMemoryRemote`,
  which binds a namespace the same way but stores a namespaced path as a plain
  key;
- `two-phase` and the three `*-between-prepare-and-commit` cases when the
  service has no `preparePush` and `commitPush`;
- `vanish-during-walk` on Windows, where creating a symlink may need Developer
  Mode;
- `clear-dirty` when `first.service` has no `clearDirty`;
- every `repair-unpushed` case when `first.service` has no
  `repairUnpushedFiles`;
- the read-only migration cases (from `read-only-methods-make-no-writes` to
  `internal-paths`) when the service has no `readRemoteIndex`, `localSyncState`
  and `isInternalPath`. Each also runs with the fixture's `namespace` under the
  same name plus `-namespaced`. Further, a case is skipped when the fixture
  lacks the hook it needs: `remoteWrites` (every mutating backend call so far)
  for `read-only-methods-make-no-writes`, `removeRemoteObject` for
  `remote-index-reports-missing-object`, `replaceRemoteObject` for
  `remote-index-reads-the-listing`, `reconnectSecond` (a new service on
  `second.cacheDir`) for `local-sync-state-persists`, and `putRootKeyObject` for
  `remote-index-object-keys-namespaced`;
- the `control-plane-*` cases unless the second service has `readControlPlane`,
  the fixture has `putControlPlaneObject` (control-plane objects stored out of
  band, without binding a service) and names a namespace; and
  `control-plane-read-never-binds` without `reconnectSecond`,
  `control-plane-read-makes-no-writes` without `remoteWrites`;
- `remote-index-matches-push-monolith`,
  `remote-index-reports-missing-object-monolith` and
  `control-plane-candidates-not-merged-monolith` unless the options give a
  `monolithFactory`, whose backend keeps a monolith index (S3 and GCS list root
  candidates only for a namespace with a monolith index).

The fixture's `md5` says what `readRemoteIndex`'s `md5` means on its backend.
Absent, an `md5` is compared only when it is a candidate (exactly 32 lowercase
hex). `"content-digest"` requires every entry for a pushed file to carry the
bytes' MD5, a promise that the push path writes such small files with one plain
PUT. `"not-digest"` is for a backend whose 32-hex tags are not MD5s, such as an
emulator or an S3-compatible store, and skips the comparison. A malformed `md5`
fails any case that reads the index.

A failing case rejects with an error that names it, such as
`sync round-trip case "push-deletes" failed: ...`.

Adopting it in an S3-style extension:

```typescript
import { assert } from "@std/assert";
import { assertSyncServiceRoundTripConformance } from "@swamp-club/swamp-testing";

Deno.test("s3 sync service round-trips", async () => {
  const result = await assertSyncServiceRoundTripConformance(async () => {
    const bucket = await createTestBucket(); // a fresh, empty bucket
    const firstCache = await Deno.makeTempDir();
    const secondCache = await Deno.makeTempDir();
    return {
      first: {
        service: new S3CacheSyncService(bucket, firstCache),
        cacheDir: firstCache,
      },
      second: {
        service: new S3CacheSyncService(bucket, secondCache),
        cacheDir: secondCache,
      },
      failNextPush: () => bucket.failNextPut(),
      cleanup: async () => {
        await bucket.destroy();
        await Deno.remove(firstCache, { recursive: true });
        await Deno.remove(secondCache, { recursive: true });
      },
    };
  });
  for (const name of ["round-trip", "push-deletes", "failed-push-retry"]) {
    assert(result.passed.includes(name), `${name} did not run`);
  }
  for (const { name, reason } of result.skipped) {
    console.log(`skipped ${name}: ${reason}`);
  }
});
```

| Option              | Default | Description                                     |
| ------------------- | ------- | ----------------------------------------------- |
| `expectPullDeletes` | `false` | Run `pull-deletes`; a pull must remove the file |

The result is `{ passed: string[]; skipped: { name, reason }[] }`.

Experimental: like `createInMemoryRemote`, its defaults (such as skipping
`pull-deletes`) follow what the S3 and GCS datastore extensions do today and may
change as those extensions change. New cases may be added, and some may skip, so
assert on the cases you rely on and log the skips rather than pinning the exact
skipped list.

## `createReportTestContext`

Fake `ReportContext` for testing report `execute` functions. Supports all three
scopes (method, model, workflow) with pre-seeded data and definition
repositories.

```typescript
import { createReportTestContext } from "@swamp-club/swamp-testing";

Deno.test("report generates markdown", async () => {
  const { context } = createReportTestContext({
    scope: "method",
    modelType: "aws/ec2",
    methodName: "create",
    executionStatus: "succeeded",
    dataHandles: [],
  });

  const result = await myReport.execute(context);
  assertStringIncludes(result.markdown, "## Summary");
});
```

| Option          | Default             | Description                            |
| --------------- | ------------------- | -------------------------------------- |
| `scope`         | required            | `"method"`, `"model"`, or `"workflow"` |
| `dataArtifacts` | `[]`                | Pre-seed data for the fake repository  |
| `definitions`   | `[]`                | Pre-seed definitions                   |
| `repoDir`       | `"/tmp/swamp-test"` | Repository directory path              |

## Model authoring escape hatch

In addition to test utilities, this package exports `ModelDefinition` (and
`defineModel`) for extension authors who hit `TS7006` — implicit-`any` errors on
`execute` parameters — when a sibling `_test.ts` file imports the model source
under strict mode. The escape hatch is a one-line wrap of the model literal:

```typescript
import { z } from "npm:zod@4";
import type { ModelDefinition } from "jsr:@swamp-club/swamp-testing";

const GlobalArgsSchema = z.object({ region: z.string() });

export const model = {
  type: "@myorg/my-model",
  version: "2026.04.21.1",
  globalArguments: GlobalArgsSchema,
  methods: {
    run: {
      description: "Run the model",
      arguments: z.object({ bucket: z.string() }),
      execute: async (_args, context) => {
        // context.globalArgs narrows to { region: string }
        return { dataHandles: [] };
      },
    },
  },
} satisfies ModelDefinition<typeof GlobalArgsSchema>;
```

No change is required for models whose tests don't import the source — the
unannotated default form in the swamp-extension-model skill still applies. See
the
[`references/typing.md`](https://github.com/swamp-club/swamp/blob/main/.claude/skills/swamp-extension-model/references/typing.md)
guide in the swamp-extension-model skill for the full rationale, worked example,
and the `defineModel` function-form alternative.

`defineBehavior` is the same function under the behavior spelling, for an
extension that writes `export const behavior = defineBehavior({ ... })`. swamp
loads `export const behavior` exactly as `export const model`, on this release
and later.

## License

AGPL-3.0-only — see
[LICENSE](https://github.com/swamp-club/swamp/blob/main/LICENSE).
