---
audience: maintainer, operator, extension-author
enables: [data]
last-verified: 2026-10-08 @ 03ca42ca
---

# Datastores

A datastore is where swamp keeps runtime data: versioned behavior data, workflow
runs, method outputs, encrypted secrets and cached bundles. Audit logs,
telemetry and run logs stay with the checkout that wrote them, whatever the
datastore (see "v3 stream directories").

Source-of-truth files (behavior definitions, workflow definitions, vault
configs) are never in the datastore. They live in the repo's top-level
`models/`, `workflows/` and `vaults/` directories, tracked in git.

## Backends

Filesystem is the one built-in backend. Others come from datastore extensions.

### Filesystem

Stores runtime data at a local path. With no datastore configured, runtime data
lives in `{repoDir}/.swamp/` in format 2. `swamp repo init` instead configures a
format 3 datastore at `.swamp/commits` (a relative `path`, so it moves with the
checkout); `.swamp/` is not committed, so a clone or new worktree creates an
empty log there on first use, and only a log inside its own `.swamp/` is created
that way (swamp-club#5652).

```yaml
# .swamp.yaml
datastore:
  type: filesystem
  path: /mnt/shared/swamp-data
```

An external path suits shared NFS mounts, or keeps runtime data out of git.

**Durable v2 writes** (swamp-club#4017). On a v2 datastore (this backend, and
the local cache of a v2 extension datastore) whose `durable` setting is on (it
is off by default, below), a data version is synced before anything publishes
it. `FileSystemUnifiedDataRepository` writes `metadata.yaml` and `raw` through
the synced atomic write (`atomic_write.ts`: the temp file synced, renamed, the
directory synced), syncs the version directory once, then the data-name and
model directories, and only then moves the `latest` marker,
itself written synced, and writes the catalog row. A writer that creates
directories syncs the parent of each one (`make_directories.ts`). The per-model
lock creates a new model's directories before the repository writes under
them, so on a filesystem datastore `createModelLock` has its `FileLock` create
them the same way (`syncCreatedDirectories`). A sync is a full one
(`FsFile.sync()`: fsync on Linux, `F_FULLFSYNC` on macOS, `FlushFileBuffers` on
Windows, which cannot sync a directory), except on macOS for the default
datastore, which uses the ordering barrier (the v2 write-sync policy, below).
On v3 the repository does not sync a version the unit commits: the
commit is durable and replay rewrites the checkout. A version whose keys
(`metadata.yaml`, `raw` or the name's `latest` marker) the checkout's
`directories` or `exclude` keep local is dropped from the commit, so nothing
replays it, and the repository syncs it as on v2 (swamp-club#4019). It asks the
bound unit through `unitAdmitsKey` (`unit_of_work_scope.ts`), which answers
with the filter the unit was opened with. One key kept local syncs the whole
version, and the directories created above it: the repository creates them
once the first version number to try is known, so the decision covers that
version's keys. On v3 the per-model lock syncs the directories it
creates when the checkout may keep data local: data is not among its
`directories`, or any `exclude` pattern is set. See
[data.md](../primitives/data.md#writing-data) for what durable means.

**Per-behavior lock waiting order (filesystem v3).** On a v3 filesystem
datastore `createModelLock` sets `fairQueue` on its `FileLock`, so runs waiting
for one behavior take its lock in arrival order, not whichever poll lands first
after a release. A waiter that finds the lock held, or waiters already queued,
creates a ticket in `{datastore}/lock-queues/{first 32 hex of sha256(lockKey)}/`
named `{seq}-{host}-{pid}-{nonce}.ticket` (`lock_queue.ts`): `seq` is one more
than the highest queued, and the nonce orders two waiters that took the same
one. Only the first live ticket tries the lock, polling at most every 50 ms
(`MODEL_LOCK_HEAD_MAX_BACKOFF_MS`); the rest poll the queue at the usual cap and
log the holder once. The head leaves the queue only once its `.lock` exists, so
a newcomer sees either a queue or a held lock. An uncontended acquire takes the
lock at once and creates no ticket. A waiter touches its ticket every third of a
10 s TTL. A waiter removes a ticket ahead of it at once when the ticket's
process is gone on this host, and otherwise only once its mtime has stood still
for the TTL by the waiter's own monotonic clock: no two clocks are compared, and
a reused pid falls back to the TTL. A waiter whose ticket was removed while it
was paused queues again at the back. A waiter that crashed on another host costs
the next arrival up to one ticket TTL (10 s), even when the lock is free.
Exclusion is still only the exclusive create of `.lock`, so a wrong, stale or
ignored ticket can make the order unfair but never admit two holders. Across
hosts on a shared mount the order is best effort, since a mount's attribute
cache can delay a ticket or its heartbeat. The queue directory name,
`lock-queues`, is reserved, so no namespace takes it. Tickets sit outside
`data/` and never end in `.lock`, so `datastore lock status` and the structural
commands' drain never see them. Every exit from the wait, a timeout or an abort
included, removes the waiter's ticket, and the `LockTimeoutError` is unchanged.
The last waiter to leave removes the queue directory; one arriving at that
moment creates it again and retries. `tryAcquire` never queues. v2, bucket
datastores, the global and workflow-run locks and the v3 writer lease keep the
unordered retry. In serve mode the behavior's lock is serve's, and its lock
routes already queue callers in arrival order ("Waiting order" under "Team mode:
serve's datastore API").

A failed sync fails the write before anything publishes the version, with a
`SyncFailedError` naming the file or directory (`Could not sync <path> to
disk: <reason>`), its path marked for telemetry. Directory syncs go through
`syncDirectoryStrict`, which skips only a directory that cannot be synced at
all (Windows; `EACCES`, `EPERM` or `ENOENT` on open; `EINVAL`, `ENOTSUP` or
`EBADF` on fsync, as PostgreSQL's `fsync_fname` does) and reports anything else,
such as `EIO` or `ENOSPC`. The lenient `syncDirectory`, which swallows every
failure, stays with the v3 read model and chunk storage. A file sync refused as
unsupported adds a hint to turn durable writes off.

One sync runs after publishing starts: the data-name directory's, which makes
the renamed `latest` marker durable. The version's own files are already
synced by then. If that sync fails, the marker already names the version, so
`advanceLatestMarker` has the caller write the catalog row before the failure
is rethrown. The write still fails, but the marker and the catalog agree on the
latest version.

The **`durable`** datastore setting turns the syncing on:

```yaml
# .swamp.yaml
datastore:
  type: filesystem
  path: /mnt/shared/swamp-data
  durable: true
```

`resolveDurableWrites` (`datastore_config.ts`) decides it: the block's
`durable` when set (a non-boolean is refused when the config is resolved), else
`SWAMP_DATASTORE_DURABLE` (`1`/`true`/`yes`/`on` or `0`/`false`/`no`/`off`; any
other value is ignored), else off. Durable writes are opt-in because each write
then costs several fsyncs: about twice the write time on a local NVMe disk, and
far more where a full sync is slow (macOS `F_FULLFSYNC`, network and spinning
disks). It applies to the filesystem backend and to an extension datastore's
local cache, and `datastore setup` keeps it across a re-run
(`SETUP_PRESERVED_DATASTORE_KEYS`). Off, writes are as before swamp-club#4017:
atomic, so they survive a process crash, but a power cut can publish an empty
version (swamp-club#3955). `swamp doctor datastores` reports such versions on a
filesystem datastore, and `--repair` rolls each record back to its last readable
version; see [data-query.md](data-query.md#unreadable-versions). The writing
construction sites of `FileSystemUnifiedDataRepository` (the repository factory,
the workflow execution service, and `data delete`, `rename`, `gc`, `prune` and
`model delete`) pass the resolved setting; any other site keeps the
constructor's default, off.

A push refused because its model lock was lost (swamp-club#3485) deletes the
refused versions, then puts back the datastore's copy of each removed file
and `latest` marker (`discardRefusedVersions` in `repo_context.ts`). It writes
in the same order as the repository (swamp-club#4033). It reads the markers
first. A marker that names a version the cache does not hold, such as the new
lock holder's next version, has that version's `metadata.yaml` restored with
the content, plus its `raw` unless the cache hydrates lazily. All content is
written next, then each restored version directory and every directory above
it up to `data/` is synced once, then the markers are written. Syncing follows
the `durable` setting; with it off the order holds but nothing is synced.

Every marker that was read is written, even one naming a version the cache
still lacks (the datastore holds no such version, or restoring it failed). A
marker left removed stays marked dirty, and the next push would delete the
datastore's copy. A local marker naming a missing version reads as no data
until the next pull replaces it. So no single failure stops the markers: a
marker that cannot be read is skipped, and a failed content restore or
directory sync is logged before the markers are written. Only a clean restore
keeps the promise that a durable marker never names content a power cut could
lose.

The refused writes also left their paths marked: a save marks the data-name
directory before it allocates a version, then the version directory and the
`latest` marker. A push walks a marked directory and deletes every remote file
under it that the cache lacks, so a later bare push deleted the new holder's
versions the cache never held, and uploaded the restored `latest` marker over
a newer one (swamp-club#4091). For each data name whose restore matched the
datastore throughout (every read answered, every write and directory sync
succeeded), the discard then calls `clearDirty` with the refused version
directories, the files restored or left removed, the `latest` marker and the
data-name directory. A name with any failure keeps its marks. A sync service
without `fetchContent` restores nothing, so its discard calls `clearDirty` for
every discarded data name: a dropped mark never reaches the datastore, and the
next pull brings the cache up to date. A sync service
without `clearDirty`, which today includes the S3 and GCS extensions, keeps
every mark, and the deletion stays possible until the extension implements
it. The refusal then warns once, naming the data names whose marks stay, that
a later push from the checkout can delete or overwrite the other run's
versions there, and that updating the extension fixes it once a release
implements `clearDirty`. A cache whose per-path marks have overflowed pushes with a whole-cache
walk that deletes what the cache lacks; `clearDirty` cannot help there.

### S3 (via `@swamp/s3-datastore` extension)

Stores runtime data in an S3 bucket. All reads and writes use a local cache at
`~/.swamp/repos/{repoId}/`, which syncs with S3 before and after each CLI
command. See [One cache per datastore](#one-cache-per-datastore) for when the
directory has another name.

```yaml
# .swamp.yaml
datastore:
  type: "@swamp/s3-datastore"
  config:
    bucket: my-swamp-bucket
    prefix: project-name
    region: us-east-1
```

Legacy `type: s3` configs are remapped to `@swamp/s3-datastore` with a
deprecation warning. The extension installs itself on first use if the
logged-in user has a trusted collective; with none, there is no auto-resolver
(`src/cli/mod.ts` `resolveTrustedCollectives`). `@swamp/gcs-datastore` is the
GCS equivalent (`src/cli/commands/datastore_setup.ts`).

The local cache is disposable. If it is deleted, or the repo is cloned on a new
machine, the next command refills it from S3.

## Custom Backends

Extensions add datastore backends in `extensions/datastores/`. Each is a
TypeScript file exporting a `datastore` object that implements the
`DatastoreProvider` interface, so data can live on any backend.

### Type Registry

The `DatastoreTypeRegistry` is a Map-backed singleton (`datastoreTypeRegistry`).
The filesystem type is registered at startup. Extension types (e.g.
`@swamp/s3-datastore`) are loaded from `extensions/datastores/` by
`ExtensionLoader` with `datastoreKindAdapter`, or auto-resolved from the
registry on first use. Names must match `@collective/name` or `collective/name`
(e.g. `@myorg/redis-store`). Registering a type twice is an error.

### DatastoreProvider Interface

A custom datastore implements seven methods; three are required:

- **`createLock`**: returns a `DistributedLock` for concurrency control.
- **`createVerifier`**: returns a `DatastoreVerifier` for health checks.
- **`createSyncService?`** (optional): returns a `DatastoreSyncService` for
  remote sync (pull/push).
- **`resolveDatastorePath`**: resolves the datastore path relative to the repo.
- **`resolveCachePath?`** (optional): resolves a local cache path for remote
  backends.
- **`registerNamespace?`** (optional): writes the namespace manifest; fails if
  the slug is taken.
- **`listNamespaces?`** (optional): returns the slugs in namespace manifests
  (see [Namespace manifests](#namespace-manifests)).

A v3-capable datastore also implements `datastoreControlPlaneStore?`,
`datastoreWideLease`, `storage?` (see
[v3 chunk storage](#v3-chunk-storage-storage1)), `replicaTarget?` and
`replicaPaths?`. `replicaTarget?` says where its Litestream replica lives: the
bucket and the datastore root's key prefix, never credentials.
`replicaPaths?` lists and removes the lineage paths under that prefix's
`_litestream/`, so a takeover's old lineage can be collected. See "Phase 4:
the replica target" and "Phase 4: replica paths" in
`datastore-litestream.md`.

Full interface: `src/domain/datastore/datastore_provider.ts`.

### Loading & Bundling

`ExtensionLoader` (with `datastoreKindAdapter`) finds `.ts` files recursively in
the datastores directory, skipping `_test.ts`. It bundles each with Deno (zod
externalized) and validates the export against `UserDatastoreSchema`. That Zod
schema requires `type`, `name`, `description`, an optional `configSchema` and a
`createProvider` factory. Files with no `datastore` export are silently skipped.

Bundles are cached in `.swamp/datastore-bundles/` and rebuilt when their content
fingerprint changes: a sha-256 over the entry point and every local `.ts`
dependency. Mtime-based freshness was unreliable with atomic-rename saves,
mtime-preserving sync tools and sub-millisecond edits (issue #125;
`src/domain/extensions/bundle_freshness.ts`).

If re-bundling fails and a cached bundle exists, the cached bundle is used
(`extension_loader.ts`). Expected failures log at debug level, others at warn.
The expected case is a bare specifier such as `from "zod"` instead of
`from "npm:zod@4"`, which cannot resolve without the project's `deno.json`
import map. Push rewrites the bare imports that map resolves in a published
extension's source (swamp-club#3637), so this is the case for a name the map
does not resolve or a `package.json` project. Only the module's own static
imports count; imports inside template literals are generated code and are
ignored.

### Custom Type Configuration

Custom types resolve in the same priority order as built-in ones. In
`.swamp.yaml` they use `type:` and `config:`:

```yaml
datastore:
  type: "@myorg/redis-store"
  config:
    host: localhost
    port: 6379
```

As an environment variable: `SWAMP_DATASTORE=@org/name:{"key":"val"}`. The
config is validated against the extension's optional `configSchema` Zod schema.

### Custom Backend Implementation Files

| File | Purpose |
|------|---------|
| `src/domain/datastore/datastore_provider.ts` | `DatastoreProvider` interface |
| `src/domain/datastore/datastore_type_registry.ts` | Type registry singleton |
| `src/domain/extensions/extension_loader.ts` | Generic extension loader (used with kind adapters) |
| `src/domain/extensions/datastore_kind_adapter.ts` | Datastore kind adapter for ExtensionLoader |
| `src/domain/datastore/datastore_sync_service.ts` | `DatastoreSyncService` interface |
| `src/cli/datastore_expression_resolver.ts` | Resolves `${{ env.* }}` and `${{ vault.get() }}` in datastore config values |

### Config Value Interpolation

String values in the datastore `config` can use `${{ }}` expressions, as
behavior and workflow definitions do. They are resolved before the extension's
schema validation and `createProvider()` factory see the config.

Two namespaces are supported.

**Environment variables**: `${{ env.VAR_NAME }}`

Resolves to the named environment variable. Startup fails if it is unset or
empty. This is the simplest way to keep secrets out of `.swamp.yaml`: the token
comes from the operator's environment (direnv, shell profile, 1Password CLI,
etc.).

```yaml
datastore:
  type: "@myorg/gitlab-datastore"
  config:
    token: "${{ env.GITLAB_TOKEN }}"
    endpoint: "https://${{ env.GITLAB_HOST }}/api/v4"
```

**Vault secrets**: `${{ vault.get(vaultName, secretKey) }}`

Resolves to the decrypted secret from the named vault. Every installed vault
type works: native `local_encryption` and extension providers like
`@swamp/aws-sm`. The vault service starts only when a `vault.get()` expression
appears.

```yaml
datastore:
  type: "@myorg/postgres-datastore"
  config:
    connectionString: "${{ vault.get(infra, pg-connection-string) }}"
```

**Limitations:**

- Only `env.*` and `vault.get()` work. The full CEL context (behavior
  references, data lookups) does not exist this early in startup.
- Extension vault bundles load straight from the `.swamp/vault-bundles/` cache
  during early boot, bypassing the extension loader. When a vault named in a
  `vault.get()` has an extension type that is not cached, as on a fresh clone
  or worktree, it is auto-resolved from the trusted collectives, as the
  datastore type is, unless the caller runs installed-only
  (`autoResolve: false`). Otherwise the error names the vault type and the
  `swamp extension pull` command.
- Vault expressions do not work with `managedConfig: true`, which stores vault
  configs in the datastore tier and would create a circular dependency. Use
  environment variables instead.

**Setup.** `datastore setup extension` resolves the expressions in `--config`
the same way, with the repo's `managedConfig` deciding whether vault expressions
are allowed, and validates, verifies and migrates against the resolved values.
It writes the expressions, not their values, to `.swamp.yaml`, so a secret
never reaches disk. The resolver reaches the libswamp setup generator through
`DatastoreSetupDeps.resolveConfigExpressions`.

The namespace follows the same rule, whether it comes from `--namespace`, from
`--config` or from the existing `.swamp.yaml`, and in `setup filesystem` too.
Setup resolves it before it compares paths, checks names, scopes a sync or reads
the outgoing control plane, and writes it back as it was written. A namespace
that does not resolve to a valid name stops setup with nothing changed. The
exception is a format 2 `setup filesystem --skip-migration`, which moves nothing
and so is the way off a datastore whose settings no longer resolve.

Setup through serve refuses a config or namespace that holds expressions instead
of resolving them: the config is client text, and resolving it would read the
server's environment and vaults for the client without checking it may read
them.

## Configuration

### Resolution Priority

Datastore config comes from, highest priority first:

1. `SWAMP_DATASTORE` environment variable
2. CLI `--datastore` argument
3. `.swamp.yaml` `datastore` field
4. Default: filesystem at `{repoDir}/.swamp/`

The environment variable format is `type:value`:

```bash
export SWAMP_DATASTORE=filesystem:/path/to/dir
export SWAMP_DATASTORE=@swamp/s3-datastore:{"bucket":"my-bucket","region":"us-east-1"}
```

The legacy `s3:bucket-name/prefix` format is remapped to `@swamp/s3-datastore`.

### Fine-Grained Control

Two optional fields decide which data goes to the datastore:

- **`directories`**: subdirectories in the datastore. Defaults to
  `DEFAULT_DATASTORE_SUBDIRS` (`datastore_config.ts`): `auto-definitions`,
  `definitions-evaluated`, `workflows-evaluated`, `config`, `data`, `outputs`,
  `workflow-runs`, `audit`, `telemetry`, `logs`, `files`, plus the bundle
  directories. Anything unlisted stays in local `.swamp/`, as the
  [output summaries](./output-summary-index.md) always do. Nothing writes
  `audit`, `telemetry`, `logs` or `files` through the datastore, so listing
  them moves no data (see "v3 stream directories"). The
  `ALWAYS_LOCAL_SUBDIRS` (`secrets`, `bundles`, `vault-bundles`,
  `report-bundles`) always stay local.
  `swamp datastore setup filesystem --directories` sets the list at setup.
- **`exclude`**: gitignore-style globs. Matching files stay local even if their
  directory is in the datastore.

```yaml
datastore:
  type: filesystem
  path: /data/my-project
  directories:
    - data
    - outputs
    - workflow-runs
  exclude:
    - "telemetry/**"
```

### Sync Timeout

The coordinator enforces a hard deadline on each direction of a remote sync
(push and pull), so a slow or stuck extension cannot hang the CLI. The first
source giving a positive value wins:

1. `--timeout <seconds>` CLI flag, per invocation, limited to 21,600 seconds
   (6 hours). `swamp datastore sync` rejects larger values (`datastore_sync.ts`
   `SYNC_TIMEOUT_CLI_MAX_SECONDS`); `swamp datastore setup extension` clamps
   them (`datastore_setup.ts`). The preferred override for a one-off large sync
   or first setup of a large repo.
2. `CustomDatastoreConfig.syncTimeoutMs` in `.swamp.yaml`. Applies to explicit
   `swamp datastore sync` and to the implicit syncs of write commands. Not used
   by `datastore setup extension`, which runs outside the flush coordinator.
3. `SWAMP_DATASTORE_SYNC_TIMEOUT_MS` environment variable, uncapped. Useful for
   a shell session during a long migration. Applies to sync and setup
   extension.
4. `DEFAULT_SYNC_TIMEOUT_MS`: 5 minutes.

The deadline raises `SyncTimeoutError` even if the extension ignores the
`AbortSignal` passed to `pushChanged(options)` / `pullChanged(options)`. It
bounds the coordinator's pull and push, each publish attempt of a behavior
lock's push (`acquireModelLocks`: the extension push, the staging before it and
the check after it, timed from inside serve's sync gate so a wait there never
counts), and `pushNamespace`, which takes the datastore's resolved timeout or,
without one, the environment's.

A lock push that passes its deadline does not release its locks at once. An
extension may ignore the signal and go on uploading, and a behavior lock
released under a running upload lets another clone pull before it lands and
write the same version number, which the late upload then overwrites. So the
extension calls the deadline cut loose (`settleByDeadline` hands them to the
push's `DetachedUploads`) keep both the behavior locks and the global push lock
for up to one more sync timeout, and the push lock's release is awaited before
the command goes on. A push of the run's versions that finishes inside that
bound, on a datastore whose publish check can read the data back
(`fetchContent`), has published the run's data: the run goes on as published,
with a warning that the push finished late. Otherwise a call that honoured the
abort could have resolved without uploading, so the run fails as before. An
upload of a two-phase `preparePush` whose commit never ran is not a publish. A
call still running at the bound is let go with a warning that it may land after
another run's, so a wedged push still does not hold a behavior until the process
is killed. A command whose process is interrupted (SIGINT's fast path) releases
at once; its uploads die with it.

A command whose work completed exits non-zero whenever its push fails or times
out, so the user sees the data did not reach the remote: a timeout as
`SyncTimeoutError`, a typed refusal with its own code, and any other failure as
`DatastorePushFailedError` (code `datastore_push_failed`), which names `swamp
datastore sync --push` as the retry. The data stays on this host. A lock push
records the run's own versions beside the cache (the pending-publish records,
see "Lock Lifecycle") before its first attempt and removes the record once the
datastore confirms them, so a push that fails, times out, or dies with its
process leaves them recorded. After a failure in the process their dirty marks
are cleared, so a push that takes no behavior lock does not send them over a
version another clone wrote under the same number since. They are published only
under the behavior's lock, by its next run on this host or by `swamp datastore
sync`. A sync, or a push with `--yes`, publishes every record under its
behavior's lock before it takes the global lock, through the same data-id check
and with its own `--timeout`. A push without `--yes` is a preview, which changes
nothing, but it can push at once when there is nothing to preview, so it refuses
while records exist (`datastore_recorded_versions_pending`). It waits for a
behavior another run holds and never touches that run's marks, which it may be
pushing. If any record is left, the sync refuses to run
(`datastore_recorded_versions_unpublished`), since its push would send those
versions unchecked. A refusal of the credentials keeps no record, as a later
lock would be refused the same way.

A run that dies before it records anything is covered by its run marker. When a
run takes its behavior locks it writes one per behavior beside the cache
(`<cache>.runs/`, naming the behavior, its process, `processHostIdentity` and
the lock's nonce). A confirmed push, or a release with no push, removes it; a
push that is not confirmed marks it abandoned. A lock push's own record names
the same run. A run is live while its behavior's lock holds its nonce (read with
a ten-second bound; without a nonce, while its process on this host runs), so a
reused pid or a container sharing the hostname never keeps a dead run alive, and
a live run's record is its own to settle. `swamp datastore sync` takes the locks
of every dead run's behavior and every settleable record's in one lock set, so
each is pulled, which replaces any version number another clone wrote first,
before the one push. It refuses while one is left, a push preview counts them
among what must be published first, and a recovery push confirmed only by
finishing late keeps the dead runs' markers, since it read back nothing of
theirs. A lock push on a datastore without `scopedSync` sends every behavior's
marked files after its own full pull, which replaces a number another clone
wrote first; the window between that pull and its push stays open until
`datastore sync` settles the dead run. The other remaining window is a request
an extension sent before its process died and that lands after the lock is
released, which core cannot fence.

A push that cannot read a model lock it must confirm is the exception to
keeping the data: the lock may have been taken over, so the run's data is
discarded as for a lost lock and the command fails with `model_lock_lost`, so a
non-zero exit leaves no data. Managed-config writes fail with their own error (see
"Where mutations write").

**Setup timeouts.** In `datastore setup extension`, a push or pull
timeout is recoverable. The datastore type is still written to `.swamp.yaml`,
and the user resumes with `swamp datastore sync --push --timeout <big>`. Hard
failures (auth, network, config) still block writing the type. Otherwise a slow
first push would leave a repo with valid credentials and config un-migrated.
A timeout while pulling the bucket a repository is leaving is not recoverable:
setup refuses and changes nothing.

The `SyncTimeoutError` message lists every fix: `--timeout`, the env var,
updating the datastore extension, releasing a stuck lock. It says "the latest
extension" rather than a version number, so it does not go stale.

See `src/domain/datastore/datastore_config.ts` (`DEFAULT_SYNC_TIMEOUT_MS`,
`SYNC_TIMEOUT_ENV_VAR`, `resolveSyncTimeoutMs`),
`src/domain/datastore/datastore_sync_service.ts` (`SyncTimeoutError`),
`src/cli/commands/datastore_sync.ts` (`--timeout` flag),
`src/cli/commands/datastore_setup.ts` (`--timeout` flag on setup extension), and
`src/infrastructure/persistence/datastore_sync_coordinator.ts`
(`runBoundedSync`).

## Path Resolution

Every file operation goes through a `DatastorePathResolver`, which decides
whether a path is in the local tier or the datastore tier:

```
DatastorePathResolver.resolvePath(subdir, ...rest) → string
```

For filesystem datastores it returns `{config.path}/{subdir}/...`. For extension
datastores (e.g. S3) it returns `{datastorePath}/{subdir}/...`, usually the
local cache. The `DefaultDatastorePathResolver` compiles exclude patterns once,
at construction.

### Namespace prefixing (giga-swamp)

When a `namespace` is set (several repos sharing one datastore, "giga-swamp"),
the resolver adds it as the outermost datastore-tier segment:
`{base}/{namespace}/{subdir}/...`, never `{base}/{subdir}/{namespace}/...`. It
is applied only in `datastorePath()`, so every datastore-tier subdir gets it.
Solo mode (empty namespace) gives byte-identical paths to an un-namespaced repo,
with no prefix or stray separator. The local tier (`localPath`, `.swamp/`) is
never namespaced.

On v3 each namespace also has a **cache root** in every checkout, where the
read model materialises its records (`v3CacheRoot`): `.swamp/<namespace>/`,
or `.swamp/` itself for the solo namespace. So on v3 the local tier shares
`.swamp/` with the solo namespace's cache root: a subdirectory a checkout
keeps local (outside its `directories`, or matching its `exclude`) is the
same directory the solo namespace's records of that subdirectory would be
written to. "v3 read model" below says how the read model keeps the two apart
(swamp-club#3691).

#### A checkout set to another namespace than its serve

A serve uses one namespace. A checkout's own namespace is `datastore.namespace`
in its `.swamp.yaml`, also while `SWAMP_DATASTORE` is set, because a command sent
to serve does not use that override. A checkout without one is never checked.
When the two
differ (swamp-club#6714):

- **A v3 checkout that writes through serve** is refused by serve's datastore
  API: a 404 whose message, "No such datastore namespace", never changes,
  because released clients compare it. The body's `namespace` field names
  serve's own, and the client words the error from it.
- **A checkout whose `serverAddress` names the server** is refused by the CLI
  before the request is sent, reads included. If serve cannot be asked, the
  command fails.
- **A server the user names** (`--server`, `--profile` or an environment
  variable) runs the command in serve's namespace, and one line on stderr says
  so. `--json` leaves the line out.

The CLI learns serve's namespace from the `namespace` field of the
`server.version` reply (`checkServeNamespace` in `src/cli/remote_run.ts`; the
rule is `serveNamespaceVerdict` in `src/domain/data/serve_namespace.ts`).
An older serve does not send it, and the command runs as before.

#### Reserved namespace names

Because a namespace is the outermost segment, one named after a layout directory
(`data`, `outputs`, ...) is the same directory as the solo layout's
`{base}/{subdir}/`. On v3 a namespace's cache root is `.swamp/<namespace>/`,
so one named after any directory swamp keeps in `.swamp/` (`vault`,
`definitions`, `datastore-bundles`, ...) would have its records written over
swamp's own files (swamp-club#3691).

`RESERVED_NAMESPACE_NAMES` in `src/domain/data/namespace.ts` is built from
`SWAMP_OWNED_DIR_NAMES` in `src/domain/datastore/datastore_config.ts`: every
first-level name swamp uses in a checkout's `.swamp/`. That is
`DEFAULT_DATASTORE_SUBDIRS`, `ALWAYS_LOCAL_SUBDIRS`, the rest of
`SWAMP_SUBDIRS` by first segment, `cache`, `start`, `pre-v3-records`
(swamp-club#3690) and the `managed-config-lockfile-unpublished` file, and the names swamp
keeps in `~/.swamp` (`repos`, `deno`, `source`, `log`, ...), which is a
checkout's `.swamp/` when the repository is the home directory. The list is
written out in the domain rather than derived from `SWAMP_SUBDIRS`, which
lives in `infrastructure/persistence/paths.ts`: deriving it would give the
namespace rules a domain-to-infrastructure import.
`integration/namespace_reserved_names_rules_test.ts` keeps it whole: it fails
when a first segment of `SWAMP_SUBDIRS` is not reserved, or when production
source spells a first-level `.swamp/` name in a path literal (`swampPath`,
`join(..., ".swamp", name)`, `SWAMP_DATA_DIR` joins), or passes a string
constant to `swampPath` or such a `join`, that a namespace could still take. A property test checks that no slug `createNamespace` accepts is
such a name.

- **Claiming** a name goes through `createNamespace`, which rejects a reserved
  name. `namespace set` also rejects a name equal to one of the repo's
  configured `datastore.directories`.
- **Loading** a name already in `.swamp.yaml` goes through `restoreNamespace`,
  which does not apply the reserved rule. On v2 a repo bound to such a name
  before it was reserved, or by hand, still loads.
- **A v3 checkout does not open** on a reserved namespace
  (swamp-club#3691). `v3RepositoryFactoryConfig` and `holdV3Writer` refuse it
  (`refuseUnsafeV3Checkout`, code `datastore_v3_reserved_namespace`) before
  recovery, the lease and catch-up, so nothing is written. v3 refuses `namespace set` and cannot be moved by
  setup, so the message (`reservedV3NamespaceMessage`) gives the one way that
  works on v3: set up a new, empty v3 datastore, then edit the repo's
  `.swamp.yaml` to a name that is not reserved and point it at the new
  datastore. Nothing is migrated; the records committed under the reserved
  name stay in the old datastore. `datastore setup filesystem --format 3`
  refuses a repo bound to a reserved name before it touches anything, with
  the v2 move-by-hand steps, since the repo is not on v3 yet; `setup
  extension --format 3` was already refused by the reserved check below.
- For a repo loaded with a colliding name, `namespace migrate` (both
  directions), `namespace unset --migrate` and the doctor un-migrated data
  repair refuse before touching anything, and `swamp doctor datastores` reports
  a failing `reserved_namespace` check (on v3, with the v3 message above; a
  retention check that would open the refused checkout reports the refusal as
  its finding). They cannot tell the namespace directory from solo data.
  `doctor datastores --repair` skips only the un-migrated data repair and
  still runs the others. The way out is a move by hand, described in the
  swamp skill's namespaces reference.
- `datastore setup extension` checks reserved names only. It writes a datastore
  block without `directories`, so the defaults apply afterwards and a configured
  directory name cannot collide. A re-run on a repo already bound to a reserved
  name is refused with the same move-by-hand steps.

#### Migration

`swamp datastore namespace migrate` moves data from the solo layout to the
namespaced one. Each `DEFAULT_DATASTORE_SUBDIRS` directory found at
`{base}/{subdir}/` is moved to `{base}/{namespace}/{subdir}/` with
`Deno.rename()`. The catalog is then invalidated so backfill rebuilds it from
the new paths. The next command to open the catalog, in this checkout or in any
other that has the new `.swamp.yaml`, first drops the rows of the namespace the
repository left (see "Former namespaces" in [data query](data-query.md)).

Migration never treats the catalog as datastore content (swamp-club#3316). On a
repo-local datastore `{base}/data/` is also where the catalog lives, so that
directory is merged entry by entry rather than renamed whole, and `_catalog.db`
and its SQLite sidecars (`CATALOG_FILE_NAMES` in
`src/domain/datastore/datastore_config.ts`) stay where they are. They are not
moved, not compared in the collision check below, and not counted as data by
the reverse check. A directory holding only the catalog is nothing to move, so
the command is safe to re-run: after a complete migration it reports nothing to
migrate, and after one that stopped part-way it moves the directories the
earlier run did not reach. A confirmed run in either direction also deletes any
stale catalog copy from `{base}/{namespace}/data/`, which earlier versions left
there by moving the catalog along with the data. It never deletes from the
directory holding the live catalog.

If a file exists at both the root and namespace paths, forward migration
compares them byte by byte. Identical copies (e.g. left by a buggy pull that
wrote namespace-stripped files to the cache root) are resolved by deleting the
root copy. Differing files still error, for the user to resolve by hand.

`--reverse` flattens namespaced paths back to solo layout. It refuses if the
un-namespaced path already holds data files, except in the subdirectories in
`MERGEABLE_ON_REVERSE` (`src/libswamp/datastores/namespace_migrate.ts`), which
are merged. `swamp datastore namespace unset --migrate` does unset plus reverse
migration. Both `namespace migrate` and `namespace unset --migrate` only preview
until `--yes`/`--confirm` is passed.

Run logs stay in the checkout in both directions (swamp-club#6595). A record names
its log by a path in the checkout, and new logs are always written to the
checkout's own `.swamp/outputs` and `.swamp/workflow-runs`. On a repo-local
datastore those are also the solo layout's directories, so migration leaves every
file `isRunLogFile` matches where it is, does not count it, and does not take it
for data at the reverse check. Versions before this moved the logs along with the
records, which made them unreadable. A forward run puts such logs back, also when
nothing else is left to migrate, and reports how many left the namespace directory
as `runLogsReturned`. Any it could not move are in `runLogsNotReturned`, with the
reason. The checks for un-migrated data skip run logs under the same rule: only
where the datastore is the checkout's own `.swamp`.

Three things are not namespaced:

- **The `_catalog.db` catalog** is repo-local at `{repoDir}/.swamp/data/`, found
  via the `catalogDbPath` helper, not `resolvePath`. On a shared datastore each
  repo has its own catalog, so one repo's backfill never overwrites another's
  rows. The `namespace` column separates the repo's own rows from foreign rows
  pulled in a later phase. Because each catalog only sees its own repo's
  writes, see "Catalog freshness" below for how catalogs on a shared
  filesystem datastore notice each other's.
- **Secrets and vault bundles** are written through `swampPath`/`localPath`
  (`.swamp/secrets`, `.swamp/vault-bundles`), never `resolvePath`. The namespace
  prefix cannot reach them, so vaults are always repo-local.
- **Run logs**, as described above.

#### Orphaned data reclamation (`swamp data prune`)

**Orphaned data** is stored data whose behavior definition no longer exists in
its namespace: the definition was deleted, or the behavior instance moved to
another namespace and left its old data behind.

`swamp data delete` and `swamp data gc` both fail on it. The on-disk layout and
the catalog `DELETE` predicate are keyed by behavior type
(`{typeDir}/{modelId}/...` and `type_normalized`), and the type normally comes
from the definition. So `delete` throws `Behavior not found`, and `gc` only applies
each item's frozen `lifetime`/`garbageCollection` policy, never collecting
`infinite`-lifetime orphans. The rows pile up, growing the index and the sync
cost of every write.

`swamp data prune` reclaims them. It walks the data root (`findAllGlobal`),
groups by `(type, modelId)`, and checks whether each group's definition still
exists. The check reads one snapshot per pass of both `models/` and
`.swamp/auto-definitions/`, answering as `findById` does, in the CLI and in
`swamp serve` alike (serve does not answer it from its definition index, which
skips a definition it cannot type). So auto-definition-backed behaviors (ones
auto-created by a direct run or a workflow, and installed `@swamp/*` behaviors)
count as live and are never pruned. A definition whose declared type is invalid
aborts the prune and deletes nothing.

A group counts as orphaned only when every file that could define it was read.
Before the first group without a live definition is reported, the prune refuses
(`definitions_unreadable`) and deletes nothing if a definition file is empty,
does not parse, is a symlink without a target, or is an auto-definition the
datastore could not materialise. The preview and `--dry-run` refuse too. The error names
the files relative to the repository and never quotes them.

Workflow report data belongs to a workflow id, and counts as live while any
workflow file swamp loads declares that id: one under `workflows/` or
`extensions/workflows/`, or one a pulled extension or an extension source
supplies, even when another file shadows it by name. The extension directories
are listed from disk on each pass, so an extension installed beside a running
serve counts before serve reloads. These reports, and only these, are held back
by an empty or broken workflow file in any of those places, by a workflow file
the extension lockfile records that is not on disk, by a lockfile that does not
parse, and by a listed source whose path is gone (`workflow_report_owners.ts`).
So does anything that vanishes while the pass reads it, as when an install
replaces an extension. In a source loaded whole, damaged files in dot-folders
and build output, such as CI workflows, are left out.

An extension may ship YAML that is no workflow, so a file there without a
top-level `jobs` key is not damaged by itself. It is when it declares the id of
reports no healthy file owns: a workflow file cut off or badly merged. The prune
then refuses and names it. A file that lost its `id` too, or was cut off inside
it, cannot be tied to its reports, which are reclaimed. Under `workflows/` every
file must be a workflow, so any without `jobs` refuses.

An extension this checkout has not installed may own reports a teammate
wrote.

Groups with no live definition are removed by the definition-free `delete(type, modelId,
dataName)`, which deletes all versions on disk and their catalog rows.

**Where a team shares the datastore, a prune leaves out others' data**
(swamp-club#6615) and lists it under `leftOut`, with the exit code still 0. The
log knows which member forwarded each record (`dataRecordersOf`):

- A member takes what only they recorded, whether the prune runs in their
  checkout or on serve. On serve's own host, that is what serve recorded itself.
- An unknown writer counts as someone else.
- Data under a create this checkout had refused is left out too, on any v3
  datastore: a later run may bring it back.
- `--include-others` takes all of it, for everyone. Data of a refused create
  that never reached the datastore is not orphaned but hidden, so no prune takes
  it: its files stay until a full rebuild of the read model.

A team means the checkout writes through serve, serve answers the request, or
the datastore is claimed. Without one only data recorded under a member's name
is left out (swamp-club#6652), so a prune reads who wrote each orphan there too.
An older serve prunes as it did before; the CLI
warns when a serve does not say what it left out.

A serve without sign-in records every caller as `@anonymous`, so it cannot tell
members apart: on a claimed datastore it leaves out all they forwarded, on an
unclaimed one it takes it. `recordedBy` names the last writer of each record
still kept, not everyone who ever wrote one.

Reclamation is irreversible and based on inference: a definition can be briefly
absent during a branch switch or migration. So prune runs only when invoked,
asks for confirmation by default, and offers `--dry-run` for a preview on the
lock-free read-only path. Otherwise it takes the global datastore lock (via
`requireInitializedRepo`), like `gc`/`delete`.

Two neighbouring concepts differ:

- **`swamp data gc`** applies the retention policy a behavior declared (lifetime
  and version cap). `prune` removes data whose behavior is gone. `gc` stays safe
  to run unattended; `prune` keeps the inferential deletion behind its own verb.
- **"Orphan recovery"** in `data_access_service.ts` does the opposite: at read
  time it keeps data reachable across a behavior's UUID change. It never
  deletes.

## Remote Datastore Sync

This section describes today's (v2) sync. The v3 datastore replicates its
single-writer `commits.db` with Litestream instead; how swamp runs it is decided
in [datastore-litestream.md](./datastore-litestream.md).

With a remote datastore (e.g. S3 via `@swamp/s3-datastore`), sync is
automatic:

```
Write commands (create, edit, delete, run, gc, etc.):

  requireInitializedRepo()           ← called at command start
    ├─ acquire distributed lock
    └─ pullChanged()                 ← download new/modified files from S3

    ─── command executes ───
    (reads/writes local cache)

  flushDatastoreSync()               ← called after command completes
    ├─ pushChanged()                 ← upload new/modified files to S3
    └─ release distributed lock

Read-only commands (search, get, list, validate, history, etc.):

  requireInitializedRepoReadOnly()   ← called at command start
    └─ (no lock, no sync)

    ─── command executes ───
    (reads local cache directly)

    (no flush needed)

Explicit datastore sync (`swamp datastore sync` and `--push`):

  requireInitializedRepo({ skipImplicitSync: true })  ← command start
    └─ acquire distributed lock
       (no implicit pullChanged, no implicit pushChanged on flush)

    ─── command executes its OWN pullChanged / pushChanged ───
    (counts reflect work the command itself performed)

  flushDatastoreSync()
    └─ release distributed lock
```

`swamp datastore sync` skips the coordinator's implicit pull/push on purpose.
Without `skipImplicitSync`, the implicit pull would move the files and the
explicit pull would find nothing, reporting `filesPulled: 0` even though data
was hydrated (lab #220). This command's job is to report what it synced, so it
does its own I/O and reports true counts.

`--pull` mode uses `requireInitializedRepoReadOnly` (no lock), like other
read-only commands.

Read-only commands skip lock and sync, so they can run alongside writes. On
filesystem datastores reads see writes at once (same directory). On S3
datastores reads see what a write command last synced to the local cache; run
`swamp datastore sync --pull` to refresh.

### Format Marker

A datastore can carry a **format marker** naming the layout it is written in.
A datastore without a marker is format 2. New datastores default to format 3
(swamp-club#5652): `swamp repo init` creates one, and `swamp datastore setup`
with no `--format` creates one when the target is new and the repository holds
no records, falling back to format 2 with a `format_2_default` warning when it
has records or a bucket extension is too old or unpinned for v3; `--server`
setups stay format 2. Setup writes the format-3 marker when it creates a v3
datastore (swamp-club#3279), and `swamp datastore migrate-v3` writes one when it
converts one (swamp-club#2865). This binary reads
formats 2 and 3 on a filesystem datastore and format 2 on every other
(swamp-club#3189).

The marker is JSON. Unknown keys are ignored so later writers can add fields:

```json
{ "format": 3, "minReaderFormat": 3, "writtenBy": "2027.01.01.1" }
```

| Key               | Meaning                                                       |
| ----------------- | ------------------------------------------------------------- |
| `format`          | Positive integer: the layout the datastore is written in      |
| `minReaderFormat` | Optional positive integer: the oldest format that can read it |
| `writtenBy`       | Optional string: the swamp version that wrote the marker      |

**Where it lives.** The marker belongs to the whole datastore, not to a
namespace:

- **Filesystem datastores:** `<path>/datastore-format.json`, at the datastore
  root. A namespace is a subdirectory of `<path>`, so namespaced and
  non-namespaced repos read the same file, and namespace migration never moves
  it.
- **Datastores whose sync service advertises `controlPlane`** (S3, GCS): the
  control-plane record `datastore-format`, at `<prefix>/_control/datastore-format`.
  A provider that implements the optional `datastoreControlPlaneStore()` is
  read through it: a read-only store keyed at the datastore-wide `_control/`
  root that binds no namespace and builds no sync service, so the read is one
  `get` (swamp-club#3191). Only a missing record reads as null; access denied
  and every other failure reject, so the read counts as failed, not absent.
  For a provider without it, core reads the record through a sync service
  built for that read alone. A sync
  service that has not pulled or pushed has no namespace bound, so the S3 and
  GCS extensions resolve the key to the root `_control/` even for a namespaced
  repo. This holds for every released S3/GCS version: before extensions#242
  (August 2026) control-plane keys were never namespaced, and since then the
  namespace binds lazily on first use. Verified against
  ministack and fake-gcs-server 1.56.1 with `@swamp/s3-datastore` 2026.08.27.3
  and 2026.10.07.1 and `@swamp/gcs-datastore` 2026.10.07.1, solo and
  namespaced. A provider whose `createSyncService`
  returns the same instance twice is skipped, because the read would bind
  that shared instance to no namespace and break the command's later
  namespaced pull. An identity check cannot see shared state behind fresh
  wrapper objects; extensions must not share namespace binding between the
  instances they return.
- **Other extensions** (no `controlPlane`, no sync service, no cache path): no
  marker can be read, so the check is skipped and logged at debug. The v3
  storage contract must require `datastoreControlPlaneStore()` of every
  v3-capable datastore, rather than relying on lazy binding.
  `assertDatastoreControlPlaneStoreConformance` in `@swamp-club/swamp-testing`
  checks an implementation.
- **Namespace-scoped credentials.** A namespaced repo whose credentials reach
  only its own `<prefix>/<namespace>/` cannot read the root record. The read
  fails, and the check is skipped, the same through either path.

**The check.** `assertSupportedDatastoreFormat`
(`src/domain/datastore/datastore_format.ts`) decides; the infrastructure reader
(`datastore_format_marker_reader.ts`) reads; `ensureSupportedDatastoreFormat`
(`datastore_format_guard.ts`) runs both.

| Marker read                                  | Outcome                                                     |
| -------------------------------------------- | ----------------------------------------------------------- |
| Not found                                    | Format 2, passes                                            |
| `minReaderFormat` (or `format`) ≤ 2          | Passes                                                      |
| `minReaderFormat` (or `format`) > 2          | Refused: `datastore_format_unsupported`                     |
| Not a marker (bad JSON or shape, > 64 KiB, not a regular file) | Refused: `datastore_format_marker_invalid` |
| Read failed (network, permissions, timeout)  | Passes, logged at debug                                     |
| Datastore cannot carry a marker              | Passes, logged at debug                                     |

A refusal is a `UserError` with that code in `--json` output and exit code 1,
and says nothing was changed. A garbled marker is refused because treating it
as format 2 is the unsafe direction. A failed read passes because blocking
offline or degraded use would change how every v2 datastore works, and the
command meets the same outage itself. The remote read is bounded by
`DATASTORE_FORMAT_READ_TIMEOUT_MS` (3 s) through a provider's datastore-wide
store, and by `DATASTORE_FORMAT_FALLBACK_READ_TIMEOUT_MS` (4 s) on the
fresh-sync-service fallback, which pays one more round trip. The `get` is
handed an `AbortSignal` that aborts at that deadline, so an extension that honours it stops its
request and retry backoff then; until then it may retry, so one transient
error does not skip the check. A remote slower than the deadline is treated as
a failed read.

**Cost** (swamp-club#3191, measured with
`scripts/bench_datastore_format_guard.ts` against local ministack and
fake-gcs-server, 20 interleaved runs per cell). With the current S3 and GCS
extensions, which have no `datastoreControlPlaneStore()` yet, each guarded
command builds two sync services and makes one control-plane `get`: on S3 that
is a `HeadBucket` credentials preflight plus the `GetObject`, two requests; on
GCS one request. Against a local emulator this adds no time distinguishable
from noise. A stalled read used to add the whole 5 s; it now adds the cap of
its path. Through `datastoreControlPlaneStore()` the check builds no sync
service and, as the extensions implement it, makes one request.

The caps were set from emulator runs with injected round trips and a slow AWS
container-credentials source, since a real bucket's first request pays
connection setup and credential resolution. A read that misses its deadline
skips the check silently, so the caps keep headroom: at 300 ms round trips and
a 1 s credentials fetch the S3 read took about 1.95 s through the
datastore-wide store, and more than 2 s on the fallback, where a 2 s cap let
a newer-format datastore through in 5 of 5 runs. With the 3 s and 4 s caps a
planted newer-format marker was refused in every run, up to a 1.5 s
credentials fetch.

**A lost marker** (swamp-club#3617). `writeDatastoreFormatMarker` writes the
marker durably: the temp file is synced and closed before it is linked into
place, and the datastore directory is synced after, so a power cut leaves no
marker or a whole one. `initializeV3Datastore` syncs the parent of every
directory it creates before the marker, and creates `commits.db` only after
the marker is durable. A marker an older swamp wrote can still be lost: a
**lost format marker** is a filesystem datastore whose root holds a
regular-file `commits.db` beside no marker, or beside a blank one (empty, or
only whitespace and NUL bytes: a file whose length reached the disk before its
content). `lostDatastoreFormatMarker` (`datastore_format_guard.ts`) only stats
`commits.db`; it never opens it. The guard never opens such a datastore as
format 2, which would write v2 files into it, and refuses it with advice for
where it was met (`lostFormatMarkerAdvice`), keeping the existing codes:

| Lost marker met | Refusal |
|---|---|
| Blank marker, any context | `InvalidDatastoreFormatMarkerError` (`datastore_format_marker_invalid`), its middle advice replaced |
| Missing, config says format 3 | `DatastoreFormatMismatchError` (`datastore_format_mismatch`): run `swamp doctor datastores --repair` |
| Missing, config says format 2 or none, or a datastore override (`SWAMP_DATASTORE`, `--datastore`) | `LostDatastoreFormatMarkerError` (`datastore_format_mismatch`), one advice text: unset the override, then repair in the repository whose `.swamp.yaml` uses it with format 3 |
| Missing, the `datastore setup` target | `LostDatastoreFormatMarkerError`: re-run an interrupted `setup --format 3`, or repair from the repository that uses it |

Every other marker refusal keeps its text byte for byte. Two ways out:

- **Repair.** `swamp doctor datastores --repair` branches to the marker repair
  only after the format guard refused the repository's datastore with one of
  those two codes, under a filesystem config that says format 3, for a
  datastore `lostDatastoreFormatMarker` recognises; any other refusal is
  rethrown unchanged. Without `-y` it previews from stats alone and exits 0.
  With `-y`, `restoreV3FormatMarker` (`v3_datastore.ts`) requires a
  regular-file `commits.db` holding a v3 commit log at a schema version from 1
  to `COMMIT_STORE_SCHEMA_VERSION`, opens it read-write without any DDL (so
  SQLite recovers a write-ahead log a crash left), removes a blank marker and
  writes a new one. A valid v3 marker already there, or written meanwhile by
  another restore, counts as restored. With `--json` it prints one object:
  `{"status": "format_marker_preview", datastorePath, markerPath, marker}`
  without `-y` (`marker` is `absent` or `blank`),
  `{"status": "format_marker_restored", ...}` with the same fields after a
  restore, and `{"status": "format_marker_not_needed", datastorePath}` when the
  marker turns out not to be lost. A failed restore exits 1 with the
  `UserError`'s own code, or `format_marker_repair_failed` for any other
  error.
- **Setup resume.** `datastore setup filesystem --format 3` on a target
  refused for a lost marker resumes when the target is a fresh skeleton
  (`isFreshV3Skeleton`) under a stricter check: `commits.db` a regular file
  with no partition heads and a compaction point of 0, an empty outbox and
  `_blobs/`, and no replication or Litestream directory, so no datastore with
  history passes for one. Two resumes can race past a blank marker: a remove
  that finds the marker already gone is ignored, and a resume whose marker
  write finds a v3 marker another wrote meanwhile syncs the directory and
  goes on, as a racing restore does. A fresh setup still refuses a marker
  that appeared.

A lost marker on a replicated datastore, whose root holds no `commits.db`, is
not recognised (see `datastore-litestream.md`).

**Where it runs.** Before anything locks, pulls, pushes or writes:

- `resolveDatastoreForRepo`, right after the config is resolved. Every
  `requireInitializedRepo*` helper starts there, as do `swamp serve` start-up
  (before hydration and pollers) and the commands that open a datastore
  themselves (namespace, lock, catalog pull, doctor).
- `acquireModelLocks`, for a config resolved some other way.
- `datastore setup filesystem` and `datastore setup extension`, against the
  **target** datastore, before the first write to it.
- Serve's dedicated audit datastores.

A config that passed, or whose check was skipped, is remembered for the rest
of the process, keyed on the config object, so one command pays one read (or
one bounded wait on a degraded remote). A refusal is never remembered. Nothing is cached across
processes: a datastore can be migrated between runs. `swamp worker` never
opens a datastore; it reaches one only through serve.
`integration/datastore_format_guard_rules_test.ts` pins every production call
that builds a sync service or takes a datastore lock, each with the reason it
is guarded.

**For writers.** The S3 and GCS extensions move every root `_control/*` record
into `<namespace>/_control/` on a namespaced push when the legacy namespaced
index `<namespace>/.datastore-index.json` exists, which marks a namespace a
solo datastore was upgraded to (`migrateRootControlPlaneToNamespace`; checked
against `@swamp/s3-datastore` 2026.10.13.1 on ministack, swamp-club#3364). A
push into a namespace that has only the current `_index/` layout moves
nothing. A guarded binary refuses before it pushes, but a binary older than
the guard does not, so a writer of the marker must leave no legacy namespaced
index behind.

**Datastore-wide writes** (swamp-club#3364). `datastoreControlPlaneStore()` may
return a `WritableDatastoreControlPlaneStore`: the same root `_control/`, with
`put`, `putIfAbsent` (create-only), `delete` and `list`, binding no namespace.
The v3 writer lease keeps its records (`writer/`) there, because one
`commits.db` has one writer whatever namespace a checkout syncs, so a
v3-capable provider must return a writable one.
`assertWritableDatastoreControlPlaneStoreConformance` in
`@swamp-club/swamp-testing` checks one: the control-plane store contract
(create-only races, a refused create leaving the record unchanged), the
read-only contract above, the root scope of its writes, and that a record
under `writer/` stays at the root through a namespaced push into a namespace
upgraded from solo, the push that triggers `migrateRootControlPlaneToNamespace`.
The suite cannot create that state itself, so the extension's test supplies
`markNamespaceUpgradedFromSolo` (for S3 and GCS: write the legacy index); the
case is skipped without it. Datastore-wide records must
never move into a namespace: serve's own boot copy takes only the prefixes in
`ROOT_CONTROL_PLANE_IMPORT_PREFIXES`, which exclude `writer/` and
`datastore-format`. That copy (`root_control_plane_import.ts`) runs once, and
marks the namespace with `migration/root-import-complete` even when the root
was empty, so a root another repository fills later is never imported. It
moves the token secrets key before its values. A namespace already holding
another co-located key keeps it, so instances that loaded it stay right, and
the root's token secrets it does not hold are re-encrypted under it; serve never
refuses to start over the key. Beside an external-key marker, or for a secret
that does not decrypt under the root's key, the root's token secrets stay behind
with a warning. Token commands run the same
token step before they create a key, but only into a namespace with no token
secrets that serve has not imported (swamp-club#5653). The S3 and GCS extensions must skip `_control/writer/`
and `_control/lineage/` in their move before a bucket can be v3. The
namespaced-push case checks a record under each.

**Declared, not inferred** (swamp-club#3414). A writable store shows only that
the lease's records can be written at the root, not that a namespaced push
leaves them there: an extension could return its existing store before its
move skips `writer/`. So `datastoreWriterLeaseStore` binds the lease only for a
provider that declares `datastoreWideLease: true`, and refuses any other with
a message naming the declaration. The declaration promises only that
`_control/writer/` and `_control/lineage/` are never moved or copied. The
replication lineages (swamp-club#3482) are published under `lineage/`, and one
moved into a namespace would hide the head a restore reads (swamp-club#3507).
The S3 and GCS extensions declare it in the release that carries the skip
(swamp-club#3395), whose writable conformance test must run the
namespaced-push case. The Phase 4 bucket opt-in
binds the lease only through `datastoreWriterLeaseStore`, so it cannot be
enabled against an extension version that does not declare it.

### Auto-definition bindings on a synced v2 datastore

An auto-definition is the only record binding a behavior name to the id its
data is stored under. On a v2 datastore that syncs a cache, a checkout's cache
can lack it (a fresh machine, a cache not pulled since a peer's run, a
binding kept checkout-local and lost with a worktree), and a by-name lookup
that reads only the cache would treat the name as new.

- **Recovery on a miss** (`src/cli/auto_definition_recovery.ts`): the CLI's
  repository context carries `recoverAutoDefinition` for a v2 custom datastore
  with a cache. When a lookup misses, it fetches
  `auto-definitions/<type>/<name>.yaml` through the extension's `hydrateFile`
  (when the type is known, the name is filename-safe and the extension
  implements it), otherwise pulls `auto-definitions` with `subdirs`, then
  looks again (`findDefinitionByIdOrNameRecovering`). A name file the
  datastore lacks falls back to the pull, since an older swamp may have stored
  the binding under its id. A datastore that cannot be reached is a warning,
  not a failure: the local answer stands, a timed-out fetch skips the pull,
  and an orphan refusal that follows names no step that deletes data, since
  the definition may be on the datastore. The fetch reads only the
  requested type's directory, so a name the datastore holds under another
  type is still created anew, as it was on a cache miss before. `behavior run`'s
  pre-lookup, workflow steps that create a definition and `behavior get` (by
  name and by id) use it. A v3 copy catches up instead, and a filesystem
  datastore's files are shared, so neither has the hook.
- **Orphan refusal**: `resolveOrCreateDefinition` refuses to create a
  definition (`behavior_orphaned`) when the catalog records data for the name
  and type under an id no definition holds (`findOrphanedOwners`); a renamed
  behavior keeps its id and is no orphan. `behavior get` reports the same
  error for a missed name or id. The catalog is local, so this sees only data
  the checkout has pulled; recovery is the primary path. On v3, where
  `reconnect` refuses (`orphansReconnectable`), the message warns against
  `swamp data prune` until the reader knows whose data it is, and points at the
  dry run, which names who recorded it. While a definition file cannot be read,
  the definition may be in it, so the message names the files and suggests neither
  (`unreadableDefinitions`).
- **A first run locks what it created**: a direct run whose definition did not
  exist creates it, or adopts the one another run just created, under the
  per-name create lock (an adopting run saves its own global arguments there, as
  a workflow step does). It then takes that behavior's lock before it evaluates
  anything or reads data, checks the name still names that definition, and holds
  the lock until its writes commit (`lockResolved` in `ModelMethodRunDeps`, supplied
  by the CLI and by serve's streamed and detached handlers). Overlapping first
  runs therefore serialize like any other runs on one behavior. As for an
  existing behavior, a CLI read or list run that needs no lock
  (`methodRunLockMode`) takes none, and a direct run through serve always locks,
  since it can rewrite global arguments. For a checkout that
  writes through serve, the definition's own early commit ("A new
  auto-definition commits first") lets serve decide the lease by the behavior's
  name; with serve unreachable when the command starts, a first run that changes
  things is refused before it saves the definition.
- **A first run publishes**: on a v2 synced checkout the binding and the run's
  data are pushed under that lock rather than left in the cache; a read or list
  run takes the publish lock afterwards. A publish that fails is a warning,
  never advice to run again (the method may have changed things); the next run
  of the behavior takes its lock and pushes. Two checkouts
  creating one new name within the window between the fetch and the push can
  still both create one; the later push wins.
- **Repair** (`swamp behavior reconnect <name> [--id] [--yes]`, `src/libswamp/models/reconnect.ts`):
  pulls, then binds the name to an id that holds data recorded under that name
  and type and that no definition holds, keeping the current binding's body
  with the id swapped (never the evaluated copy, which holds resolved values).
  It writes under the behavior locks of the target and of the binding it
  replaces, refusing if that binding is no longer the one previewed; the push
  carries the binding,
  so every checkout's next sync takes the real id. The shadow's own data is
  left for `swamp data prune`. It refuses a v3 datastore before opening it:
  a v3 lookup never creates a shadow, and v3's identity rule forbids a create
  taking an id records are stored under.

### Serve Runtime Data Refresh

In a multi-instance `swamp serve` deployment on a shared remote datastore, an
idle server does not see a peer's runtime output by itself. Write commands sync
when they run, but `data.query` reads the local cache without pulling.

Serve runs three background pollers to fix this:

- **ConfigPoller** refreshes managed configuration. It pulls `config/` and
  invalidates catalogs when the pull changed anything, then, when the
  config-tier lockfile's content hash changes, fetches the pinned extensions
  the instance lacks or holds at another version and reloads the extension
  registry. See
  "Extension auto-reload via config poller" below. It runs whenever
  managedConfig is active, and without a sync service it checks only the hash.
- **AccessDataPoller** (`subdirs: ["data/swamp/grant", ...]`) refreshes
  access-control grants and groups, then reloads the policy snapshot. It is
  the one poller that also runs without a sync service: on a v2 filesystem
  datastore the files are shared but each instance's policy snapshot is not,
  so it fingerprints those directories and reloads on a change another
  process made (swamp-club#3371). The other two have nothing to do there: a
  peer's data and auto-definitions are read straight from the shared files,
  and the shared-datastore write tracker (swamp-club#2858) keeps each
  checkout's query catalog current.
- **RuntimeDataPoller** (`subdirs: ["data", "auto-definitions"]`) refreshes the
  `data/` subtree (runtime behavior output), then invalidates the query catalog
  so the next `data.query` rebuilds from the new local files. It pulls
  `auto-definitions/` in the same pull, because a definition a peer creates
  while serve is running is looked up in the local cache: token authentication
  resolves a server token's definition by name on every connection, and worker
  enrollment runs the enrollment token's definition. Without it a token minted
  on one instance was rejected by its peers until they restarted
  (swamp-club#2481).

On a v3 datastore none of the three polls (swamp-club#4120): there is no
sync service, so the access and runtime pollers never start, and the config
poller only hashes the lockfile, its interval kept as the retry for a
reload that failed. Every commit a serve node sees, its own and, on a
follower, the leader's commit feed, keeps it current instead ("Team mode:
forwarding and the commit feed").

None of them pulls `workflow-runs/`. A pull overwrites a local file that
differs from the remote index, and a run saves its record between its pushes
with no gate held, so a pull landing there would undo a save the next push
then never sends. An instance's copy of a run it does not drive therefore
goes stale after boot. Serve's continuation of suspended runs is built for
that: it never refreshes a run record, and a continuation claim in the
control-plane store stops an instance with an old copy from resuming a run a
peer already resumed (see "Continuation claims" in
[workflows](../primitives/workflows.md)).

All three run every 30 seconds by default (set with `swamp serve
--datastore-poll-interval`, `SWAMP_DATASTORE_POLL_INTERVAL` or the `serve.yaml`
key `datastore-poll-interval`; minimum 1 s), starting when a
`DatastoreSyncService` is available. They are independent: a config-only pull
does not count as a runtime refresh, and vice versa.

Every poller pull runs under serve's **sync gate** (`src/serve/sync_gate.ts`),
in exclusive mode. Handler mutations and every run's syncs hold the same gate.
So a pull can never land between a local delete and the push that deletes the
remote object, and it can never prune index entries a run push is committing
(see the serve handler obligation below). Each pull is hard-limited by
`POLLER_PULL_TIMEOUT_MS`, so the gate comes back even if an extension ignores
the AbortSignal.

A poller never makes runs wait for it. It takes the gate only when the gate is
idle, retrying every second for most of its interval without joining the queue.
If the gate never frees, it skips the cycle and logs a warning with its count of
consecutive skips. After `POLLER_ESCALATE_AFTER_SKIPS` (three) skips in a row it
queues for the gate instead, so a steady stream of run pushes can delay a poller
but never starve it. Only a login mint's push of its own token paths goes ahead
of a queued poller, one batch at a time. A poller never pulls ungated, and `stop()`
ends any wait for the gate at once.

The RuntimeDataPoller gives **eventual visibility**, not immediate consistency.
An idle peer sees committed output within one polling interval of it reaching
the remote. Under steady run load it can take about four intervals: three
skips, then an escalated cycle. The same bound applies to changes reaching the
AccessDataPoller, and to a newly minted token being accepted by a peer: until
the peer's next pull, it rejects the token as unknown. A worker enrolling on a
peer that already has an enrollment token's record but not its definition is
refused as retryable (`token_not_synced`), and the peer never creates a
definition of its own for the token. The query catalog is
invalidated only after a successful pull that reports changes, so quiet cycles
keep fast cached reads.

### SyncContext and SyncCapabilities

Extensions advertise capabilities through the optional `capabilities()` method
on `DatastoreSyncService`:

```typescript
capabilities(): SyncCapabilities {
  return { scopedSync: true, namespacedSync: true };
}
```

`SyncCapabilities` (`src/domain/datastore/datastore_sync_service.ts`) has
`scopedSync`, `scopedPullConfined`, `lazyHydration`, `namespacedSync`,
`twoPhaseSync`, `previewPush` (makes `sync --push` preview first unless
`--yes`/`--confirm`), `controlPlane`, `configRefresh` and `pathScopedPush`.

**`pathScopedPush`**: when `true`, `pushChanged` honours `relPaths`. It pushes
exactly those cache-relative paths, marked or not, and never walks the whole
cache, even under a bulk mark. It clears only their marks, by generation, never
arms the pull fast path, and uploads them or rejects; a rejected push leaves
every mark in place. Only the login mints send
it, and they fall back to a namespace push when it rejects. The `path-scoped-push`
cases of `assertSyncServiceRoundTripConformance` check it.

**`controlPlane`**: when `true`, the sync service exposes `controlPlaneStore()`
for small records read and written in the datastore directly. A workflow that
contains a `wait_for_signal` step runs on a custom datastore only when this is
advertised and the store implements `putIfAbsent`, since the wait's records must
be visible to every host at once. `assertControlPlaneStoreConformance` in
`@swamp-club/swamp-testing` checks a store against that contract.

**`namespacedSync`** (Phase 6): when `true`, the extension handles the
`namespace` field on `DatastoreSyncOptions`, limiting its index walk and upload
to `{namespace}/` in the remote. Extensions without it still receive the field
but should ignore it and sync everything, as in solo mode.

When `scopedSync` is `true`, swamp core passes `pullChanged()` and
`pushChanged()` a `SyncContext` listing the behaviors being worked on:

```typescript
interface SyncContext {
  models?: ReadonlyArray<{ modelType: string; modelId: string }>;
}
```

Extensions map this to their own storage: S3 extensions filter by key prefix,
MongoDB extensions build a query filter, and so on.

**Capability gating.** Core passes context only if the extension advertises
`scopedSync`. Without `capabilities()`, or with `{ scopedSync: false }`, the
extension gets `pullChanged()` / `pushChanged()` with no arguments, as today.

**Graceful degradation.** If `capabilities()` throws, core falls back to full
sync. The try/catch wraps only the `capabilities()` call, not pull/push.

**Per-behavior loop.** `acquireModelLocks` calls `pullChanged()` once
per behavior as it takes each lock. With `scopedSync`, each call's context holds
only the behavior whose lock was taken, so the extension pulls one behavior per
call.

**Push path.** The flush function calls `pushChanged()` once (not per behavior)
under the global lock. With `scopedSync`, the context holds all behaviors,
deduplicated. With `twoPhaseSync`, the push splits into `preparePush` (outside
the global lock) and `commitPush` (under it); see "Two-Phase Sync" below.

**Catalog rebuild invariant.** `synced = true` is set after `pullChanged()`
succeeds on both scoped and full paths, unless it resolved to `0`. It is
returned in `{ flush, synced }` and checked at every call site in `src/cli` and
`src/serve` (21 at last count) to trigger `catalogStore.invalidate()`. It must
never be skipped or moved. The one narrowing is serve's step lock hook: when
every pull that changed files was scoped on a datastore declaring
`scopedPullConfined`, it refreshes only those behaviors' catalog rows, and it
still invalidates when the catalog is unpopulated or the refresh fails.

**`scopedPullConfined`**: when `true` beside `scopedSync`, the extension
promises that a scoped pull changes only the named behaviors' files under
`data/`, whatever part of its index it read, and core names those behaviors in
the lock result (`syncedModels`). A pull resolving to `void` still invalidates.
No released extension declares it: the S3 and GCS extensions read and pull the
whole index for a behavior with no data shard. The `scoped-pull-confined` case
of `assertSyncServiceRoundTripConformance` checks the promise.

This is a v2 mechanism. On a v3 datastore an invalidate makes the read model
replay every commit (see "Rebuilds"), so a v3 path never invalidates: the read
model's catch-up writes the catalog rows. Every invalidate on serve's paths,
the managed-config boot step in `src/cli/managed_config_sync.ts` included, is
pinned with the reason it cannot run on v3
(`integration/serve_catalog_invalidate_rules_test.ts`, swamp-club#4387). That
boot step restores pulled extensions on v3 too, and a restore invalidates
nothing, since the catalog does not index extension sources (swamp-club#6306).

A pull that resolves to `0` changed nothing in the local cache, so the catalog
is still accurate. Skipping the invalidation then avoids a full catalog
backfill, which on a large repo would otherwise run while the per-behavior lock
is held (swamp-club#2553). That makes the `pullChanged` return value part of the
sync contract: the number of local cache files written or removed, `0` only when
nothing changed, and `void` when unknown (treated as changed). The S3 and GCS
extensions return the downloaded count, and neither removes local files during a
pull.

**Catalog freshness.** An invalidated catalog keeps its rows, because a full
backfill is additive (swamp-club#1581), so four rules keep reads current:

- `CatalogStore.invalidate()` advances a `generation` counter in
  `catalog_meta`. A backfill reads the generation before walking the disk and
  marks the catalog populated only if it is unchanged, so a backfill that
  overlapped an invalidation cannot mark stale rows fresh.
- While the catalog is unpopulated, `DataQueryService.getLatestRecord` compares
  a known row with the on-disk `latest` marker and, if the marker names another
  version, upserts that version and returns it. Without this, a row whose
  content still exists after a pull kept answering with the old version.
  Foreign-namespace rows are never refreshed this way.
- A filesystem datastore has no sync service, so nothing invalidates after a
  peer writes. When its data lives outside the repo's `.swamp/` (a shared
  directory), `createCatalogStore` attaches a `SharedDatastoreWriteTracker`.
  Each catalog rewrites its own token in `.catalog-writers/` at the datastore
  tier root after every data write, and `isPopulated()` invalidates when
  another writer's token changed (swamp-club#2858). The tokens are plain files,
  not SQLite, because WAL is unsafe on network filesystems. A backfill never
  writes a token, so two catalogs cannot invalidate each other in a loop.
  Token I/O is best-effort: a token that cannot be written is logged and the
  data write still succeeds, and tokens that cannot be read are logged and
  treated as a foreign write. A recreated catalog (deleted `_catalog.db`, or a
  schema-version bump) gets a new writer id and leaves its old token behind;
  old tokens never change, so they cost one read each but never invalidate,
  and the directory grows only with catalog recreations.
- On format 2, opening the catalog drops the rows of a namespace that is neither
  the repository's own nor pulled, so a namespace change leaves no second copy
  (swamp-club#6571, "Former namespaces" in [data query](data-query.md)).

### Namespace-Scoped Sync

When a repo sets a `namespace` in `.swamp.yaml`, push and pull cover only that
namespace's subtree in the remote. This is how two repos share one S3 bucket
without syncing each other's data.

#### How namespace flows through sync

1. **Config → coordinator.** `repo_context.ts` passes
   `datastoreConfig.namespace` to `registerDatastoreSync({ namespace })`, which
   stores it on the `SyncEntry`.
2. **Coordinator → extension.** The coordinator passes `{ signal, namespace }`
   to `pullChanged()` on pull and to `pushChanged()` on push (flush). The
   namespace field is included only when non-empty; solo-mode calls omit it.
3. **Per-behavior path.** `acquireModelLocks` reads `datastoreConfig.namespace`
   and passes it with the `SyncContext` (behavior list). With `namespacedSync`
   advertised, both are passed. With only a namespace (no `scopedSync`), the
   extension gets `{ namespace }` alone.

#### Per-namespace index partitioning

> **Extension design.** This section describes the `@swamp/s3-datastore`
> extension's index design; none of it is implemented in this repo.

> **See also:** The [shard-first index](#shard-first-index) design extends
> partitioning beyond per-namespace to per-behavior shards covering all
> datastore subdirectories and removes the monolithic index.

Extensions advertising `namespacedSync: true` partition their remote index per
namespace:

- **Pull**: fetch `{namespace}/.datastore-index.json`; walk only keys under
  `{namespace}/`.
- **Push**: upload only files under `{namespace}/`; write
  `{namespace}/.datastore-index.json`.
- **Solo mode** (no namespace): use the global `.datastore-index.json` and walk
  all keys, as before namespaces.

The zero-diff fast path (sidecar fingerprint + dirty flag) is per namespace: the
sidecar caches the ETag of the namespace's index, not the global one. A repo
that has written nothing skips sync in O(1), however much data other namespaces
hold.

Push must never delete keys outside the namespace prefix. It uploads files under
`{namespace}/` and updates only that namespace's index. Other namespaces' keys
are invisible to the walk and untouched.

#### Namespace manifests

Registering a namespace (`swamp datastore namespace set`) writes a
`.namespace.json` manifest to the datastore:

```json
{
  "namespace": "infra",
  "repoId": "uuid-of-the-repo",
  "registeredAt": "2026-06-03T00:00:00.000Z"
}
```

It lives at `{namespace}/.namespace.json` in the remote (extension backends) or
`{datastorePath}/{namespace}/.namespace.json` (filesystem). It has two uses:

- **Conflict detection**: registration fails with a clear error if a manifest
  already exists with a different `repoId`.
- **Discovery**: `swamp datastore namespace list` scans for `.namespace.json`
  files (`src/cli/commands/datastore_namespaces.ts`,
  `src/libswamp/datastores/namespace_list.ts`). A v3 datastore writes no
  manifests: there the list is the namespaces its `commits.db` partition heads
  name, read with a read-only connection, plus the current namespace before
  its first commit (swamp-club#3301). `createNamespaceListDeps` builds the
  listing for the CLI and serve alike.

A manifest that is not valid JSON, lacks string `namespace` and `repoId`
fields, or has a `registeredAt` that is not a string, is never skipped: namespace commands refuse with an error naming the
file (swamp-club#3319). Skipping it would let `datastore setup` treat a
namespace whose owner cannot be read as unclaimed.

For extension datastores, `DatastoreProvider.registerNamespace()` and
`DatastoreProvider.listNamespaces()` manage manifests through the remote API
(S3 PUT/GET, or GCS). After the remote write, swamp core also writes the
manifest to the local cache at `{cachePath}/{namespace}/.namespace.json`.
Otherwise the extension's `pushChanged()` orphan detection would find no local
copy and delete the remote one (swamp-club#834). For filesystem datastores, the
built-in `namespace_manifest.ts` utility reads and writes manifests directly.
Both methods are optional on `DatastoreProvider`. Without them, the CLI warns
that conflict detection is unavailable and only updates `.swamp.yaml`.

### Two-Phase Sync

> **Next step:** `commitPush` still reads, merges and writes the full monolithic
> index. The [shard-first index](#shard-first-index) design removes it:
> `commitPush` touches only the affected per-behavior partition shard(s), so
> lock-hold time scales with the write size, not the total index.

When an extension advertises `twoPhaseSync: true`, swamp core splits the push
in two to shorten the global-lock critical section:

```
Single-phase (default — pushChanged under global lock):

  acquire global lock
  pushChanged()          ← entire sync: index read + file upload + index write
  release global lock

Two-phase (twoPhaseSync: true):

  preparePush()          ← file uploads only, outside global lock
  acquire global lock
  commitPush(manifest)   ← index merge only, fast
  release global lock
```

This helps when many per-behavior writers in one namespace run at once. Without
it, each writer holds the global lock for a full push, so all writes queue. With
it, the slow file I/O (`preparePush`) overlaps across writers and only the fast
index merge (`commitPush`) is serialized.

#### Extension contract

Extensions implement two optional methods on `DatastoreSyncService`:

- **`preparePush(options?)`**: upload new and changed files and return an opaque
  `PushManifest` of what changed. Do NOT update the remote index. Do NOT clear
  the dirty flag; if `commitPush` fails, it must stay set so the next push
  retries.
- **`commitPush(manifest, options?)`**: read the **current** remote index, not
  a cached copy, since another writer may have committed after `preparePush`.
  **Merge** the manifest entries in; never replace the whole index. Write the
  index back, and clear the dirty flag only after that write succeeds.

`PushManifest` is opaque to core, which passes it from `preparePush` to
`commitPush` unread. The extension defines its contents.

#### Integrity guarantees

Core provides these, so extensions need no concurrency control of their own:

1. **Global lock on `commitPush`.** The index read-modify-write is always
   serialized; two `commitPush` calls never overlap.
2. **Per-behavior locks across both phases**, held from before `preparePush` to
   after `commitPush`. The symmetric drain in structural commands waits for
   them, so a concurrent delete or GC cannot interfere.
3. **Additive merge.** Per-behavior locks keep concurrent writers on separate
   file paths, so their manifests never conflict. `commitPush` merges into
   whatever the index currently holds.
4. **Catalog export before upload.** `.catalog-export.json` is written before
   `preparePush`, so it is uploaded with the files. It is a full snapshot of the
   local catalog, so a concurrent overwrite still gives a correct (more
   complete) result. This avoids an export that changed but was never uploaded.

#### Fallback

Extensions that do not advertise `twoPhaseSync`, or lack
`preparePush`/`commitPush`, keep the single-phase
`pushChanged`-under-global-lock path, with no regression.

### Shard-First Index

> **Extension design.** This section describes the `@swamp/s3-datastore`
> extension's index design and is not implemented in this repo. Core's only
> part is the optional `migrateMonolithToShards?()` method on
> `DatastoreSyncService`, its `MigrateIndexResult`, and the
> `swamp datastore migrate-index` command that calls it.

Even with two-phase sync, `commitPush` reads, parses, merges and rewrites the
whole monolithic `.datastore-index.json` under the lock. On a busy namespace
with a large index, this can take so long that few concurrent writers fit in
the 60-second lock timeout.

Shard-first splits the index into per-behavior shard files under `_index/`, and
`commitPush` reads and writes only the shard(s) it touches. The monolith is no
longer the source of truth during `commitPush`. Lock-hold time depends on the
write size (typically KB), not the index size (possibly hundreds of MB).

#### Partition scheme

Each datastore subdirectory has a partition key strategy:

| Subdirectory              | Partition key pattern                      | Granularity  |
|---------------------------|--------------------------------------------|--------------|
| `data/`                   | `data--{type}--{modelId}`                  | Per behavior |
| `outputs/`                | `outputs--{type}--{modelId}`               | Per behavior |
| `definitions-evaluated/`  | `definitions-evaluated--{type}--{modelId}` | Per behavior |
| `workflows-evaluated/`    | `workflows-evaluated--{workflowId}`        | Per workflow |
| `workflow-runs/`          | `workflow-runs--{workflowId}`              | Per workflow |
| `auto-definitions/`       | `auto-definitions`                         | Single shard |
| `audit/`                  | `audit`                                    | Single shard |
| `telemetry/`              | `telemetry`                                | Single shard |
| `logs/`                   | `logs`                                     | Single shard |
| `files/`                  | `files`                                    | Single shard |

Behavior-scoped subdirectories (`data/`, `outputs/`, `definitions-evaluated/`)
get a shard per behavior. Low-cardinality ones (`audit/`, `telemetry/`, etc.)
get one shard each, since they are small and rarely written concurrently.

Each shard is `_index/{partitionKey}.json`. A `_meta.json` file lists all
partition keys and a monotonic `commitSeq` counter:

```json
{
  "version": 2,
  "partitions": ["data--mytype--abc123", "outputs--mytype--abc123", "audit"],
  "commitSeq": 42,
  "lastCompacted": "2026-07-01T12:00:00.000Z"
}
```

- `version: 2` marks shard-first, unlike the earlier `version: 1` (dual-write)
  format. A reader seeing `version: 1` knows the monolith is still
  authoritative.
- `commitSeq` increments on every `commitPush` and replaces the monolith ETag as
  the zero-diff fast path fingerprint.

#### Push path (`commitPush`)

Every index write is a compare-and-swap merge. The global lock does not
serialize it, because serve-handler pushes take this path without the lock. A
writer must assume the remote shard changed under it:

1. Read `_meta.json` for the current partition list and `commitSeq`.
2. Read each shard the manifest entries touch, keeping its etag (S3) or
   generation (GCS).
3. Apply **only this writer's** upserts and removals to the shard as read.
   Never rewrite a shard from the local view: entries the local view lacks
   belong to other writers and must survive.
4. Write each shard back conditionally (`If-Match` / `ifGenerationMatch`). On a
   lost race, re-read and re-merge instead of overwriting.
5. Merge `_meta.json` the same way: append new partition keys and set
   `commitSeq` to the value read plus one.
6. Clear the dirty flag.

A store that answers `NotImplemented` to a conditional PUT falls back to
merge-on-write without compare-and-swap, and warns once.

`preparePush` is unchanged. It uploads files outside the lock and returns an
opaque manifest of the affected relative paths, from which `commitPush` derives
partition keys.

#### Pull path

**Scoped pull** (`pullChanged` with `context.models`): read the relevant
behavior shard(s) from `_index/`. With `_meta.json` at version 2, no monolith
fallback is needed.

**Unscoped pull** (`pullChanged` without context): read `_meta.json` for all
partition keys, fetch every shard in parallel, and merge into the in-memory
index. N parallel GETs replace one monolith GET, which on S3/GCS is usually
faster than fetching one large object.

#### Memory contract

In `swamp serve`, the sync service is a singleton created at startup and shared
by all pollers and handlers for the life of the process. Any state
`pullChanged` accumulates across calls is a memory leak.

Rules:

1. **Stream file content to disk.** Do not keep downloaded bodies
   (`Uint8Array`, `ArrayBuffer`) in instance state after writing them to the
   cache. Prefer streaming (`ReadableStream.pipeTo`) to buffering
   (`transformToByteArray`). If you must buffer, scope the reference to the
   download function so it is freed once the write completes.

2. **Bound or flush internal indexes.** If you keep an in-memory index (e.g. a
   `Record<string, IndexEntry>`), write it to disk after each `pullChanged`
   instead of growing it across calls. On a serve singleton it would grow
   without bound along with the datastore.

3. **No file-content hashing in the JS heap.** Compare local files to remote
   hashes with a streaming hasher (`node:crypto.createHash`), not by reading
   whole files with `Deno.readFile`.

These rules are convention only; the interface cannot express memory use.
The conformance suite in `packages/testing/` documents the expectation.

#### Shard cleanup

A shard emptied by deletions is left in place as an empty object, not deleted.
S3-compatible stores ignore `If-Match` on DELETE, so a delete cannot be
conditional and would race a concurrent add to the same shard. The key is
removed from the `_meta.json` partitions list only while a HEAD still shows the
etag/generation this push wrote. If another writer has refilled the shard, the
key stays.

#### Zero-diff fast path

The sidecar caches `commitSeq`. On the next sync the extension reads
`_meta.json` and compares `commitSeq`. Unchanged means skip, with no per-entry
work. Changed means fetch the relevant shard(s).

#### Migration

Migrating from the monolith to shard-first is a one-time explicit step, never
triggered by normal writes. Otherwise several writers on a freshly upgraded
extension could each read a large monolith and write redundant shards.

Run it from the CLI:

```
swamp datastore migrate-index
```

The command takes the distributed lock and calls `migrateMonolithToShards()` on
the active sync service, which:

1. Reads the existing `.datastore-index.json`.
2. Partitions all entries into shards using the scheme above.
3. Writes all shard files to `_index/`.
4. Writes `_meta.json` with `version: 2` and `commitSeq: 1`.

As a structural command it runs under the lock, so migrations cannot race. It is
idempotent. If the monolithic index is empty, it lists existing shard files in
`_index/` and rebuilds `_meta.json`.

Edge cases:

- **Filesystem datastore**: reports that index migration is only for
  sync-capable custom datastores.
- **Extension without migration support**: advises updating to an extension
  version that supports shard-first indexing.
- **Empty datastore**: recovers from the `_index/` listing if shards exist.

**Before migration:** When `_meta.json` is missing or `version: 1`,
`commitPush` and `pullChanged` use the monolithic path, as before shard-first.
An info-level log says migration is available via
`swamp datastore migrate-index`. Upgrading the extension alone causes no
regression.

#### Backward compatibility

**Phase 1 (initial release):** `commitPush` writes shards as the source of truth
and also writes the monolith as a derived copy. Old extension versions read the
monolith; new ones read shards.

**Phase 2 (future major version):** Stop writing the monolith. Old extension
versions must upgrade.

**Old writers:** An old version may write the monolith but not shards.
Shard-first readers fall back to the monolith when `_meta.json` is missing or
`version: 1`. This fallback is permanent and stays after migration.

#### Namespace interaction

In namespaced mode the shard path is `{namespace}/_index/`. The partition scheme
is unchanged; existing path resolution adds the namespace prefix. `_meta.json`
and all shards are per namespace.

#### Recovery

If `_meta.json` is missing or corrupt, the extension lists the `_index/` prefix
with `ListObjectsV2` to find all shards and rebuilds `_meta.json`, with no
operator action.

If one shard is missing or corrupt, the extension uses the monolith for that
shard's entries, if the monolith exists. If not, it rebuilds the shard by
listing objects under the shard's path prefix.

### Zero-Diff Fast Path (Extension Guidance)

At production scale most syncs have nothing to do: the local cache already
matches the remote index. Walking every index entry each time makes these O(n)
when they could be O(1). Extension authors implementing `DatastoreSyncService`
SHOULD add a zero-diff fast path that returns `0` with no per-entry work when it
can prove cache and remote match.

The recommended pattern is a **fingerprint + local-dirty watermark** in a small
sidecar file in the cache directory:

- **Remote fingerprint**: a cheap, backend-native change token for the remote
  index. S3 uses the object ETag; GCS the `generation` number. Any monotonic
  identifier from a metadata-only request (HEAD-equivalent, not the index body)
  works. Cache the last value seen on disk.
- **Local-dirty flag**: set `true` by every code path that writes to the cache
  (e.g. the extension's `pushFile` equivalent). Cleared only after a successful
  writeback or a verified zero-diff pull. It must default to `true` if the sidecar
  is missing or corrupt, so the slow path runs.

On `pullChanged` and `pushChanged`, the fast path makes one metadata request for
the remote index. If the fingerprint matches the sidecar and the dirty flag is
`false`, it returns `0`. On any mismatch, corruption or doubt it falls through
to the full walk. The fast path must never skip real work.

The sidecar is client-local: never uploaded, excluded from the sync walker, and
always safe to delete to force a full re-check.

#### `markDirty()` contract

Swamp core writes into the cache directly. The persistence repositories
(`FileSystemUnifiedDataRepository`, `YamlOutputRepository`,
`YamlWorkflowRunRepository`, `YamlEvaluatedDefinitionRepository`) call
`atomicWriteFile` / `atomicWriteTextFile` / `Deno.remove` on paths the sync
service walks. These writes bypass the extension's write path, so the dirty flag
would stay `false` and the next `pushChanged` would skip real work.

`markDirty()` on `DatastoreSyncService` closes this gap. It takes an options bag
with an optional `relPath`, so extensions that track dirty state per path can
record which path changed instead of flipping one global bit:

```typescript
markDirty(options?: DatastoreSyncOptions): Promise<void>;

interface DatastoreSyncOptions {
  signal?: AbortSignal;
  /** Cache-relative path of the file about to be written or removed. */
  relPath?: string;
  /** Domain-level sync context, passed when the extension advertises scopedSync. */
  context?: SyncContext;
  /** Namespace whose data subtree this sync operation targets (Phase 6). */
  namespace?: string;
  /** When true, pull downloads only metadata files (lazy hydration). */
  metadataOnly?: boolean;
  /** Restrict the sync to these datastore subdirectories. */
  subdirs?: readonly string[];
}
```

The contract has eight rules:

1. **Before and after the write.** `markDirty` fires before the cache write,
   and again once the write or removal has landed, including one that throws
   part-way (swamp-club#2421). At the first call the file is not on disk yet,
   so extensions MUST NOT act on `relPath` synchronously. Record it as a hint
   for the next `pushChanged`. A push that starts between the two calls can
   upload the old bytes, or re-upload a file about to be removed; the second
   call marks the path again, so a push MUST NOT drop a mark recorded after it
   started.
2. **Absence-on-disk = delete.** If `pushChanged` later finds a recorded
   `relPath` missing from the cache, the extension SHOULD delete the remote
   record. One signal covers create, update and delete.
3. **`undefined` `relPath` = bulk.** No `relPath` means core could not tie the
   change to one path (`rename`, `deleteAllByWorkflowId`, `clearAll`).
   Extensions with a per-path dirty set MUST either invalidate the set (stop
   trusting it) or mark the next `pushChanged` for a full walk.
4. **Process restart loses the set.** Extensions holding the set in memory MUST
   do a full walk on the first `pushChanged` after start. Persisting it to a
   sidecar is allowed but optional.
5. **`relPath` is cache-relative + forward-slash.** It is relative to the
   directory from `DatastoreProvider.resolveCachePath`, with forward slashes on
   every OS, matching the `.datastore-index.json` key convention. **Extensions
   using `relPath` for disk access on Windows MUST convert to native
   separators** (e.g. `@std/path` `join`) before `Deno.stat`/`Deno.readFile`/etc.
   Core never sends a `relPath` that escapes the cache. The hook
   (`buildMarkDirtyHook` in `src/cli/repo_context.ts`, shared by the CLI and
   serve) maps a path under the repo's `.swamp/` onto the cache layout, and
   sends nothing for a path outside both. That is repo-local config such as
   `models/`, `workflows/` and `vaults/` without managedConfig, which the
   datastore never syncs. The S3 and GCS extensions treat an escaping `relPath`
   as bulk (rule 3), so forwarding one would turn the next push into a walk of
   the whole cache (swamp-club#2415).
6. **Backward compatibility.** `relPath` is optional. Existing implementations
   (`@swamp/s3-datastore`, `@swamp/gcs-datastore`, the filesystem no-op, every
   test mock) work unchanged: the single-watermark pattern still meets the
   contract, since any `markDirty` call sets the dirty flag.
7. **Field scope.** Core sets `relPath` only on `markDirty`. It means nothing on
   `pullChanged` or `pushChanged`; it sits on the shared `DatastoreSyncOptions`
   for source compatibility only.
8. **Bulk overrides per-path within one operation.** Some operations send both a
   bulk signal and per-path signals. In `rename`, the first `markDirty()` has no
   `relPath` (bulk, for tombstone and latest-marker writes that do not split by
   path), then the inner `save()` of the new name sends a per-path signal.
   Extensions MUST let a bulk signal override per-path signals from the same
   operation. Simplest approach: keep a `bulkInvalidated: boolean` flag beside
   the dirty set, and do a full walk in `pushChanged` whenever it is true.

#### `clearDirty()` contract

`clearDirty(relPaths)` is optional (swamp-club#4091). Core calls it after it
undoes writes it had marked: a push refused because its model lock was lost
discards the refused versions and, when the service has `fetchContent`, puts
back the datastore's copy of each file (see "Lock Breakglass" below). Core calls
`clearDirty` with or without `fetchContent`. The marks those writes left would make the next
push delete the new lock holder's files under a marked directory and upload a
stale `latest` marker over the holder's.

1. **Exact keys only.** A mark is dropped when its key equals one of
   `relPaths`. A parent's or child's mark is a different key and stays.
2. **Only marks made before the call.** A `markDirty` that starts during or
   after the call keeps its mark. Snapshot the marks to drop when the call
   begins, as a push snapshots the marks it walks.
3. **Bulk and overflow stay.** Neither flag is cleared.
4. **Nothing remote.** No remote read or write, and no pull watermark change.
5. **Keys as `markDirty` received them**: cache-relative, forward-slash, with
   the namespace prefix when there is one.
6. **Idempotent.** An unmarked path is ignored.

Core treats the method's presence as the capability. `createInMemoryRemote`
models it, and the conformance suite's `clear-dirty` case holds an adapter to
it. `@swamp/s3-datastore` and `@swamp/gcs-datastore` do not implement it yet.

#### `repairUnpushedFiles()` contract

`repairUnpushedFiles({ namespace, dryRun, exact, signal })` is optional
(swamp-club#4112). It recovers files written into the cache behind the sync
service and never marked, which no push sends: before swamp-club#4100 was
fixed, `datastore setup extension` could copy `.swamp/` into a cache whose
sidecar was clean, push nothing and delete the source. A bare `markDirty()`
is not a safe recovery. Its bulk walk drops the pending per-path marks
(recorded deletions among them) and uploads stale copies over newer remote
ones. Marking each file overflows the dirty-path cap into a walk that deletes
remote keys the cache never pulled. So the extension finds and uploads the
files itself, shaped like `repairNamespaceContamination`.

1. **Unpushed** means a regular file (`lstat`; a symlink is never followed)
   that passes exactly the push walk's filter, lies under `{namespace}/` (or
   anywhere outside a foreign namespace's directory when there is none), is
   absent from both the live remote index and the last-synced index, and is not
   recorded as peer-deleted (rule 10). A file in the last-synced index but gone
   from the remote is a peer's deletion, not unpushed.
2. **Local versions the remote lacks are reported, never uploaded.**
   `alreadyPresent` counts files absent from last-synced whose key the remote
   holds, as an entry or an unindexed object, with other bytes. Two counts
   compare with the last-synced index, never the live remote, so a stale copy
   is not a local change:
   - `locallyModified` counts files that differ from their last-synced entry;
   - `unknown` counts entries with no sha256 whose size matches and mtime does
     not, when `exact` cannot settle them.

   `peerDeleted` counts files recorded as peer-deleted (rule 10).
   `remoteMovedOn` counts last-synced keys the remote has since changed, for
   information only. Each count is computed on its own.
3. **`dryRun` mutates nothing** and finds unindexed objects with one listing
   of the namespace prefix.
4. **`exact`** hashes a file whose mtime differs from its last-synced
   `localMtime`, and settles an `unknown` entry by a streamed hash of the remote
   object when the remote entry is unchanged since last-synced.
5. **Shard index only.** A v1 monolith is refused, pointing at `swamp datastore
   sync --pull` and then `swamp datastore migrate-index`.
6. **Create-only uploads.** Each unpushed file is uploaded with a conditional
   create that records its sha256 (S3 `If-None-Match: *`, GCS
   `ifGenerationMatch=0`). Index entries for the created files are committed
   in batches through the shard compare-and-swap. There is never an
   unconditional write: an endpoint without conditional create rejects. A 409
   conflict, or a refused create that left no object, is retried up to a fixed
   limit.
7. **Refused creates are settled in the same run.** An object at the key whose
   sha256 matches the local file is an earlier upload of ours, and is indexed.
   Any other object is `alreadyPresent`, and the remote is left as it is.
8. **Pending work is untouched.** Nothing is deleted. Dirty state is never set
   or cleared, so an upload helper that marks the cache dirty is not reused; it
   is read only to report `pendingChanges`. The sync fingerprint (commit
   sequence, index ETag, last-verified time) never advances. The uploaded
   entries are merged into the on-disk last-synced index.
9. **Failures.** Without a last-synced index, reject rather than guess.
   Batches already committed stay committed.
10. **Peer deletions are recorded.** A pull drops a key a peer deleted from
    the last-synced index but may keep the local copy: releases up to
    2026.10.01 never removed copies, and current ones keep an edited or marked
    copy, or every copy when the peer deleted the last file in scope. That
    copy is then absent from both indexes, like a file written behind the sync
    service, and uploading it would bring the peer's delete back to every
    cache. So an extension that implements the method also records, whenever
    any operation drops a key from the last-synced index while a regular file
    stays at its path, that key in a peer-deleted record persisted in the
    cache (an internal file the push walk skips). It forgets a key once the
    remote holds it again or the local file is gone. A path under a file that
    replaced its directory has no file: that error is absence, not a failure,
    or every later pull fails on it. A recorded file counts in
    `peerDeleted`, never in `unpushed`, and is never uploaded. A delete this
    cache pushed leaves no local file, so it is not recorded, unless the push
    deleted a file still on disk (a directory taken as absent).

Limits: a delete pulled before the extension kept the peer-deleted record left
none, so a copy an earlier release kept still reads as unpushed. A file pulled
only by a models-scoped pull is recorded in last-synced
only once the extension merges scoped pulls into `.datastore-index.json`.
Files the remote already holds with other bytes are reported, never recovered.
If a peer's unconditional upload overwrites a key just created and the peer's
commit then fails, the index entry describes the peer's bytes.

`createInMemoryRemote` models the method; the conformance suite's
`repair-unpushed` cases hold an adapter to it. `@swamp/s3-datastore` and
`@swamp/gcs-datastore` implement it from `2026.10.30.1`
(`UNPUSHED_REPAIR_MIN_EXTENSION_VERSION`). That release also records scoped
pulls in last-synced and keeps the commit sequence monotonic
when `migrate-index` or contamination repair rebuilds the index.

`assertSyncServiceRoundTripConformance` in `@swamp-club/swamp-testing` holds
every `DatastoreSyncService` adapter to this contract, delete propagation and
two-phase push semantics, by syncing two caches over one backend. The suite is
experimental: like `createInMemoryRemote`, its defaults follow what the S3 and
GCS datastore extensions do today and may change as those extensions change.

**Core obligation.** Repositories writing into the cache call the dirty hook at
the start of every public mutation method. These are `save`, `append`, `delete`,
`rename`, `allocateVersion`, `finalizeVersion`, `removeLatestMarker`,
non-dry-run `collectGarbage`, and the equivalents on the three yaml
repositories. The call comes before any write, so a crash mid-write leaves the
watermark dirty. A dirty flag plus a slow walk always recovers; a lost dirty
flag does not.

**Per-call granularity emitted by core.**

| Method                                     | `relPath`                                                       |
| ------------------------------------------ | --------------------------------------------------------------- |
| `save`, `append`, `allocateVersion`        | data-name directory (version not yet allocated)                 |
| `removeLatestMarker`                       | data-name directory                                              |
| `delete(version=specific)`                 | version directory                                                |
| `delete(version=undefined)`                | one signal per version directory + latest marker file (see below) |
| `finalizeVersion`, `finalizeVersionDeferred` | version directory (version known)                              |
| `saveDeferred`                             | data-name directory                                              |
| `rename`                                   | old name's data-name directory (see below)                       |
| `collectGarbage` (non-dry-run)             | one signal per removed version directory, or the data-name directory when the whole name goes |
| `pruneExcessVersions` (write-time cap)     | one signal per removed version directory                         |
| Yaml repos: `save`, `delete`, `deleteOlderThan` | per-yaml file path                                          |
| Definition repo: `save`, `delete`          | target file path                                                 |
| Workflow repo: `save`, `delete`            | target file path                                                 |
| Evaluated workflow repo: `save`, `delete`  | target file path                                                 |
| Evaluated workflow repo: `clear`           | workflows-evaluated directory                                    |
| `deleteAllByWorkflowId`                    | workflow's runs directory                                        |
| Evaluated definition repo: `clearAll`      | definitions-evaluated base directory                             |

`delete(version=undefined)` matches the `collectGarbage` pattern and falls back
to the data-name directory if it cannot list versions. For `rename`, the inner
`save()` sends its own per-path signal for the new name.

`advanceLatestMarkers` and `rollbackVersions` send nothing; they rely on the
signal from `saveDeferred` / `finalizeVersionDeferred`
(`src/infrastructure/persistence/unified_data_repository.ts`).

Filesystem datastores have no fast path and no sync service, so markDirty is a
no-op for them.

**Unit of work (datastore rework Phase 1).** `UnitOfWork`
(`src/domain/datastore/unit_of_work.ts`) is the seam later phases build on.
Repositories stage each change (`write` or `remove` with an absolute path, or
`bulk`) before writing, and a use case commits the unit once the operation is
done. The legacy adapter (`src/infrastructure/persistence/legacy_unit_of_work.ts`)
forwards each staged change to the dirty hook straight away, `markDirty(path)`
for a write or remove and `markDirty()` for bulk. It keeps the timing (a signal
before each write and one once it has landed) and the order of bulk and
per-path signals, and never batches or deduplicates.
`commit` waits for any stage still in flight, runs once, and spends the unit
even when it fails.

Repositories route their signal through `withChangeSignalled`
(`src/infrastructure/persistence/unit_of_work_scope.ts`), which sends each
change through `signalChange` before the write runs and, on v2, again once it
has settled, even when it throws (swamp-club#2421). The signal before keeps a
v3 unit's pre-write check and leaves a path marked if the process dies
mid-write. The signal after is skipped for a hook that requires a unit (v3):
the commit-log unit already holds the change. The data and output
repositories (swamp-club#2979), the definition, workflow, evaluated definition
and evaluated workflow repositories (swamp-club#2980), the workflow run
repository (swamp-club#2992) and the vault config repository (swamp-club#2995)
stage a typed change at each call site: `write`
for a path that exists after the operation, `remove` for one that is gone after
it. A definition or workflow `delete` that leaves its resolved path in place,
because that file declares another entity sharing the id, stages a `write` of
it. No repository has a private `notifyDirty` now. The legacy adapter forwards
`write` and `remove` the same way, so the marks sent do not depend on the kind.

A change is staged before its write, so its kind is the intended effect: a
`remove` whose removal then fails (EACCES, say) names a file still on disk.
That is harmless while the legacy adapter turns every kind into the same mark.
When Phase 2 gives `remove` its own meaning, a use case must not commit a unit
of work whose operation failed.

When an operation runs inside `runInUnitOfWork`, the
repository stages the change into that ambient unit of work, but only when the
unit is bound to the repository's own hook instance in the unit-of-work binding
registry (see "v3 commit-log unit of work" below; until swamp-club#3240 only the
legacy adapter could bind a unit). A unit belongs
to one repository context, so a second context in the same process (side-by-side
repos, namespace migration) never hands it its changes. Otherwise the repository
calls its hook as before, and with no hook (filesystem datastores) it does
nothing. The scope is an `AsyncLocalStorage` store, so concurrent operations
each see their own unit, and a promise started inside a scope keeps it after the
scope returns. A write that lands after its unit committed is rejected. No
production code opens a scope yet (pinned empty in
`integration/datastore_write_seams_rules_test.ts`): the flush paths still push,
and nothing else changes. Phase 2 opens scopes from use cases.

**End of Phase 1 (swamp-club#2996).** Every hooked datastore-tier repository
stages typed changes through `signalChange`. Two rules in
`integration/datastore_write_seams_rules_test.ts` hold this: inside the
datastore-tier repository classes the hook field appears only as the first
argument of `signalChange`, and under `src/infrastructure/persistence/` only
`legacy_unit_of_work.ts` and `unit_of_work_scope.ts` call a mark hook. The
first rule scans only the classes in `DATASTORE_TIER_REPOSITORIES`, so a new
hooked repository must be added to that list. At the end of Phase 1 writes
still marked through `signalChange`'s hook fallback, because nothing opened a
scope. Phase 2 removes that fallback once every write path runs inside a scope;
see route-2 reporting below.

**Phase 2: use cases own the unit of work (swamp-club#3025).** Every libswamp
use case that writes through a datastore-tier repository runs its whole
operation inside a unit of work:

- `LibSwampContext.openUnitOfWork()` opens one per operation. Children from
  `withTimeout` and `withSignal` keep the factory. A context built without one
  opens an unbound unit, which no repository stages into.
- `withUnitOfWork` (`src/libswamp/unit_of_work.ts`) opens a scope around each
  use case. It runs each step of the use case's stream inside the unit and
  commits once after a `completed` stream finishes. Every other ending calls
  `abandon` once: the stream yields `error`, throws, ends on another terminal
  (`workflowRun` ends `suspended` or `cancelled`), or the consumer stops early.
  `result()` stops at `completed`, so most use cases end through abandon even
  when they succeed. For legacy units the ending does not change what is
  pushed, because the root decides. A Phase 3 unit that discards on abandon
  must treat `completed` followed by `return()` as success, and decide what to
  commit on `suspended` and `cancelled`.
- `abandon` is on the port (swamp-club#3032): the operation ended without
  completing, and the staged changes are not committed. It spends the unit like
  `commit`. A legacy unit's changes have already reached the hook and today's
  paths push them on failure too, so a legacy unit with a flush also flushes on
  abandon. A Phase 3 commit-log unit discards instead; the difference is
  deliberate. A change staged after a unit ended goes to its nearest open
  ancestor, or follows `afterCommit`; an abandoned unit no longer collects work
  that outlives its stream (a detached nested run).
- **Root and child units (swamp-club#3032).** `runInRootUnitOfWork`
  (`src/infrastructure/persistence/repo_unit_of_work.ts`) runs one command or
  request in a root unit over `repoContext.markDirty` with the push as its
  flush. It always ends the root: `commit` when the work resolved, `abandon`
  when it threw, so a legacy root pushes once on every outcome, as the CLI and
  serve do today. If the work threw and the push failed too, the work's error
  is rethrown and the push error goes to `onFlushError` or a warn log; if only
  the push failed, its error is thrown. A unit opened while a unit for the same
  hook is ambient is a child: it forwards each change to the hook at once,
  records it in itself and every open ancestor, and its `commit` and `abandon`
  never flush. Nested use cases roll up the same way. A nested
  `runInRootUnitOfWork` opens a child when it is given no push, and throws
  when it is given one, so a push is never dropped silently. Composition
  code stages its hand marks through the root: `root.stage({ kind: "bulk" })`
  replaces a bare mark, and `root.stage({ kind: "write" | "remove", path })` a
  per-path mark, each forwarded as the identical hook call. swamp-club#3034
  adopts it for serve.
- **Root checkpoints (swamp-club#3053).** A root can push partway through:
  `runInRootUnitOfWork` takes a `checkpoint` option, the mid-operation push
  the caller makes, and `root.checkpoint()` waits for every mark the root and
  its children sent before the call, then runs it. The root stays open and
  still flushes once when it ends. A root opened without the option throws,
  as does a nested call's child (the outer root owns the checkpoint) and a
  nested call given its own checkpoint, so a checkpoint is never dropped. A
  failing checkpoint rejects inside the work, as a direct push did.
  `checkpoint` lives on `RootUnitOfWork` and the legacy adapter, not on the
  domain `UnitOfWork` port: what a Phase 3 commit-log unit means by a partial
  commit is a Phase 3 decision. `root.checkpoint({ signal })` passes the
  signal to the option and resolves with what it resolved with, so a caller
  that bounds the push can abort it and read the count of files pushed
  (swamp-club#3192). `currentRootUnitOfWork(markDirty)` returns the root
  opened around the current call over that exact hook (a nested call's
  child sees the outer root), for code that publishes through its
  operation's root without being handed it.
- **CLI commands in root units (swamp-club#3033).** Every CLI write command
  runs its write section in `runCommandInRootUnit`
  (`src/cli/command_root_unit.ts`), whose flush is the push the command made
  before, at the same point:
  - Behavior-lock commands split `ModelLockResult.flush()` into `push()` and
    `release()`. `push` is the root's flush, and `release` runs after the root
    has ended, so the locks are released after the push, as before. `flush()`
    is still push-then-release for per-step locks inside a workflow run, its
    one remaining caller (swamp-club#3055).
  - Commands that pushed only once their mutation completed (the
    managed-config commands through `runManagedConfigMutation`, worker prune,
    datastore config migrate) pass `pushWhen: "completed"`, which
    `runInRootUnitOfWork` applies (swamp-club#3055), so a failed command
    still pushes nothing.
  - A push that fails after the command completed is always thrown, past the
    command's `onCleanupError`, and a release that fails after it is logged
    and never replaces it (swamp-club#4673). `onCleanupError` gets a failed
    release, and a failed push only when the command itself threw, so neither
    hides the command's own error.
  - Former bare marks are `root.stage({ kind: "bulk", reason })`. Access token
    mint and worker token create and revoke also push mid-command (mint and
    create then read the token back). That push is the root's checkpoint
    (`runCommandInRootUnit`'s `checkpoint` option, swamp-club#3053), pinned
    in `PINNED_CHECKPOINT_CALLS`, and the root still makes the end-of-command
    lock push.
  - Commands on the global lock run in a root since swamp-club#3055; see
    "One flush path" below.
  - The use-case sync characterization switches on `rootUnit` for these rows,
    checking that the root staged every mark and that pushes keep their place
    relative to lock release (`syncOrder`, recorded before the change).
    `PINNED_CLI_ROOT_UNIT_COMMANDS` and `PINNED_LOCK_FLUSH_CALLERS` list the
    commands with a root and the callers of the combined flush.
- **Serve roots (swamp-club#3034).** Each serve handler that pushes through
  `pushChangedToRemote` after its work, on every outcome, runs that work in a
  root whose flush is `pushChangedToRemote(ctx)`. The root opens where the
  handler's `try` began, inside its sync gate, so a refused request still pushes
  nothing and every reply keeps its place relative to the push.
  `cancelLocatedRunAndPush` (`src/serve/suspended_run_cancel.ts`) does the same.
  `executeWorkflowWithLocks` (`src/serve/deps.ts`) runs each workflow run from
  the `workflow.run` handler, webhooks and the scheduler in a root whose flush
  is the post-run push under the gate's shared mode. Each step's behavior lock
  still pushes on its own when the step releases it. A run's root stays open for
  the whole run, so every change its steps stage is held in the root's
  `staged()` list until the run ends. Each entry is a path, so this costs little
  today, but a Phase 3 unit that keeps payloads in that list must bound or spill
  it for long runs. The device auth mint, grant publishing and `access.reload`
  stage their per-path re-marks through `stageWritesThenPush`
  (`src/serve/stage_writes_then_push.ts`), a root that covers only the marks and
  the push, as a failed write pushed nothing before. It pushes only once every
  mark was staged (`pushWhen: "completed"`), because a legacy root also flushes
  on abandon.
- **Serve success-only, method run and resume roots (swamp-club#3035).** The
  handlers that push only after a successful reply (behavior, vault and workflow
  create, edit and delete, and `vault.migrate`) run their work in a root whose
  flush pushes only once that reply was sent. A root always commits there,
  because those handlers answer their own failures, so the flush checks the
  reply rather than the outcome. `model.method.run` runs the run in a root
  whose flush is its push under the gate's shared mode, once the run completed
  (a use case that reports an error still completes). A run that took behavior
  locks pushes them as the root's flush instead, on every outcome, and releases
  them after the root (swamp-club#3055). `workflow.resume` and the detached
  resume (`startDetachedResume`, `src/serve/resume_launcher.ts`) push on every
  outcome as their root's flush.
  The detached resume's root ends after its terminal frame; its cleanup and
  the parent's auto-resume run after that, so the parent's resume opens a root
  of its own rather than one nested in the child's, which would throw. If its
  root cannot open, it still ends its stream with an error frame.
- **One flush path (swamp-club#3055).** Every production push is a root's
  flush or checkpoint, or a pinned deliberate exception:
  - `runInRootUnitOfWork` hands its flush the outcome (`{ completed }`) and
    takes `pushWhen: "always" | "completed"`, the one "push only on success"
    option; the CLI's root, `stageWritesThenPush` and the serve method-run
    handlers use it instead of their own flags.
  - Serve `model.method.run` makes the behavior lock's push its root's flush on
    every outcome and releases the lock after the root. The reply, telemetry,
    cancel or run deregistration and stream terminal keep their place: before
    a lock's push, and around the no-lock push as before.
  - The CLI commands that pushed only at the `flushDatastoreSync()` teardown
    (workflow delete, data gc, data prune, run gc, the `--all` evaluates,
    model validate with check options, datastore compact) run in
    `runInCoordinatorRoot` (`src/cli/coordinator_root.ts`), whose flush is
    the global lock's coordinator push (`pushGlobalLockAtEnd`). As at
    teardown, a push timeout is thrown after a completed command and dropped
    after a failed one. `workflow evaluate` with dynamic behavior references
    gives that push to the root it already opens, since a second root would
    nest. The teardown stays as a safety net and finds nothing left to flush.
  - Per-step behavior locks inside a workflow run keep `ModelLockResult.flush()`
    (push, then release): the step's lock owns its push and release, and Phase
    3 replaces behavior locks with leases.
  - The push functions live in `src/infrastructure/persistence/push_paths.ts`
    (`pushNamespace`, `pushNamespaceCounted`, `pushModelLockScope`,
    `pushGlobalLockAtEnd`); commands
    and handlers pass them as a flush or checkpoint and never call
    `pushChanged` themselves. `PINNED_DIRECT_PUSHES`
    (`integration/datastore_write_seams_rules_test.ts`) lists every production
    `pushChanged` call: the push paths, the coordinator, and the deliberate
    exceptions (`datastore sync`, `datastore setup`'s migration push, serve
    start-up and token GC, serve background GC). In
    serve, a push-path call outside a root's flush is pinned in
    `integration/serve_root_unit_rules_test.ts`; `pushChangedToRemote`, the
    push path the handlers' flushes call, is the only one.
- **Route-2 reporting (swamp-club#3056).** `signalChange`'s hook fallback
  (route 2: a hooked write with no unit bound to its hook ambient) still marks
  exactly as before, then reports the write. The report runs after the mark,
  so it can never stop one.
  - In production it logs a warning under `["datastore", "unit-of-work"]`,
    once per call site per process, naming the change and the first stack
    frame outside `src/infrastructure/persistence/`. The stack is captured
    only on route 2.
  - Tests replace the warning through `useUnscopedChangeReporterForTesting`,
    which only tests may call. `withUnscopedWriteGuard`
    (`integration/unscoped_write_guard.ts`) fails a test when production
    code (`src/`, not a test file) writes on route 2, even when the code
    catches the error and only logs it. Writes made from test code are
    ignored. The guard wraps every `withRowRepos` test and `captureUnits`
    run (the use-case characterization, root-unit harness, remote failure,
    serve root-unit and CLI root-unit tests), and the peer propagation and
    dirty coverage harnesses.
  - `PINNED_UNSCOPED_WRITERS` in the guard module lists the production
    callers still allowed on route 2, each with a reason. It is empty: every
    route-2 caller found runs in a root. The pushing ones make their push the
    root's flush: serve bookkeeping GC, server-token GC and serve shutdown's
    run interrupts (swamp-club#3252). The rest run in a
    root with no flush, which forwards each mark to the hook at once and
    pushes nothing, as before: the device-auth mint, `access.reload` and the
    grant commit (their writes, before the root `stageWritesThenPush` already
    opens for the push), serve boot reconciliation and its continuous tick,
    the OAuth collective refresh's token
    updates and revokes, `model.validate` (whose behavior checks receive the
    hooked repositories), `run.doctor`'s fix, worker data-plane writes and
    capability deletes, and the CLI's
    `workflow cancel`, `workflow recover`, `behavior cancel` and `run doctor`.
  - Hand marks never pass through `signalChange` and are not reported; they
    stay pinned in `PINNED_MARK_CALL_SITES`.
  - Route 2 is removed in a follow-up once nothing reports: no route-2
    warnings in dogfooding, or in the swamp-uat datastore and serve suites run
    against a release that contains this change, and
    `PINNED_UNSCOPED_WRITERS` still empty.
- The CLI (`libSwampContextForRepo` in `src/cli/repo_context.ts`) and serve
  (`handlerLibSwampContext` in `src/serve/handlers/shared.ts`) bind each unit to
  `repoContext.markDirty` itself, through `repoUnitOfWorkFactory`
  (`src/infrastructure/persistence/repo_unit_of_work.ts`). A unit over any other
  function would collect nothing.
- Commit pushes nothing yet: every production unit has no flush, so marks
  reach the sync service as before and the four flush paths keep pushing.
  Production units forward a change staged after commit to the hook
  (`afterCommit: "forward"`), so a write that escapes its use case never fails
  a command. Tests build units with `"reject"` through
  `useUnitOfWorkFactoryForTesting`, and the use-case sync characterization
  checks that each use case's units staged exactly the marks it made.
- `PINNED_TRANSACTIONAL_USE_CASES` lists the wrapped use cases.

Deliberately unbound: commands whose deps build their own unhooked repositories
(`behavior create`, `workflow create`, `vault create`, `vault migrate` on the
CLI), read-only contexts, and commands with no repository context. Their writes
have no hook to bind to, so nothing changes for them.

What still marks by hand, all owned by Phase 2 (`PINNED_MARK_CALL_SITES` lists
each site):

- `swamp datastore sync`, which owns its pull and push
  (`src/cli/commands/datastore_sync.ts`). The other CLI write commands stage
  their marks through their root unit (swamp-club#3033).
- `pushManagedConfigChanges` (`src/cli/managed_config_sync.ts`), which sends
  a bare mark. No command calls it since swamp-club#3033: the managed-config
  commands stage the bare mark through `runManagedConfigMutation`'s root. The
  per-path `pushManagedConfigPaths` and both deferred variants had no callers
  and were removed.
- Namespace migration: `datastoreNamespaceMigrate`
  (`src/libswamp/datastores/namespace_migrate.ts`) and its CLI deps
  (`buildMigrateDeps` in `src/cli/commands/datastore_namespace.ts`).
- The serve start-up definition migration, which marks each moved file by path
  (`serveCommand` in `src/cli/commands/serve.ts`).
- The namespace catalog export, marked by path after it is written before a
  push (`writeCatalogExportIfNeeded` in `src/cli/repo_context.ts`).

`buildMarkDirtyHook` in the same file is pinned too, but it is the hook itself,
not a hand mark.

Serve's device auth, grant tracking and access reload stage their marks
through a root (swamp-club#3034).

**The extension lockfile publishes through a root's checkpoint
(swamp-club#3192).** `ManagedLockfileTransaction`
(`src/libswamp/extensions/managed_lockfile_transaction.ts`) runs each
outermost `run` inside a root unit of work, which its `inRoot` option opens
around the lock's acquire and release. A nested `run` joins the outer one and
its root. Its publish, `createRootLockfileSync`, stages one write of exactly
the lockfile into that root (found with `currentRootUnitOfWork` by hook
identity) and pushes at the root's checkpoint, bounded by the datastore's sync
timeout, before the global lock is released. With `mustUpload`, a checkpoint
that reports sending nothing rejects. A publish with no root throws
`LockfilePublishWiringError` rather than push by hand. It is never wrapped as
an unpublished change or deferred to a warning, so a wiring mistake cannot
read as a datastore failure. The roots have no flush, so the checkpoint is the only
push:

- CLI (`buildManagedLockfileTransaction` in `src/cli/managed_config_sync.ts`):
  a root over the transaction's own mark hook per outermost run, whose
  checkpoint is `pushNamespaceCounted`. It is per run, not per command,
  because the extension commands resolve the datastore only on their first
  lockfile use. A CLI `extension rm` or `update` therefore opens two: the
  refresh before it reads the lockfile, and the change.
- Serve (`extensionLockfileTransaction` in
  `src/serve/handlers/admin_handlers.ts`): a root over `repoContext.markDirty`
  itself, inside the handler's exclusive sync gate, with the same checkpoint.

The pending record, the replay of an earlier unpublished change, the CLI's
`throw` and serve's `defer` on a failed publish, and the errors and codes are
the transaction's own. swamp-club#2865 has the reasoning.

**Serve handler obligation.** Serve code never calls a bare `markDirty()`.
Mutations that go through repositories with per-path `markDirty` wired
(behavior, workflow, data, output, definition and vault config repos) rely on
the repositories' signals. This covers the mutation handlers, the OAuth
server-token mint in `device_auth_handler.ts`, and `access.reload`, which
reconciles grant files through the definition and data repos. `vault.create`,
`vault.edit` and `vault.migrate` write through serve's shared vault config
repository (swamp-club#2995). `vault.migrate` removes the old config through it
too, so the scoped push deletes the remote copy. Otherwise the config poller
would bring it back as a second config with the same name. The per-path signals
are enough, and they drive the extension's scoped walk, which detects deletions
by absence on disk (rule 2). A bare `markDirty()` sets `bulkInvalidated` in the
extension and overrides the per-path signal. That has two costs:

- **Dropped deletions.** The full walk skips deletion detection unless the
  per-path set overflowed, so remote deletions are silently lost
  (swamp-club#2273).
- **A full-cache push.** The push rebuilds the index from every remote shard
  and hashes every cached file. On a cache filled by pulling, a change to a few
  files then costs time proportional to the whole cache. On the login mint this
  made every `swamp auth server-login` slower as the datastore grew
  (swamp-club#2408), and every vault or access change did the same
  (swamp-club#2415).

The repositories used to mark a path dirty only before they wrote it, so a push
could land between a repository's mark and its write. That push found the path
absent (or its old bytes), treated it as a delete (or uploaded the old bytes)
and cleared the mark, and the writer's own push then had nothing to upload.
Serve's gate now keeps run pushes (shared mode) out of every handler mutation
(exclusive mode), so a run finishing at the same moment can no
longer do this to a gated handler (swamp-club#2405). Concurrent runs still
share the gate and can still do it to each other, and so can a login mint that
shares it (below), which the re-mark covers. The OAuth mint and
`access.reload` also re-mark their paths, by path, after the writes and just
before `pushChanged()`: the mint for the token's definition file and data
folder, `access.reload` for each grant definition it created and each grant data
folder it wrote. A reload that changes nothing marks nothing, so its push takes
the fast path. With an extension older than 2026.10.24.2, a push already
running when the re-mark lands still clears it, because that extension resets
the whole dirty set when a push completes.
swamp-club#2421 has two halves. Core now marks before and after every
repository write and remove (`withChangeSignalled`), so a push that cleared
the first mark mid-write leaves the second one for the next push. The
extension half ships in `@swamp/s3-datastore` and `@swamp/gcs-datastore`
2026.10.24.2 (swamp-club#3860): each mark gives its path a new generation, a
push snapshots the marks it walks, and its commit clears only those whose
generation is unchanged, so a mark made while a push runs survives it. A push
no longer bulk-marks itself, so a failed scoped push keeps its path marks and
its recorded deletes (swamp-club#2907). A file that vanishes mid-walk is
skipped and stays marked, a dangling symlink is skipped, and atomic-write
temp files are never walked. With an older extension, a push already running
when the second mark lands can still clear it. The re-marks above stay: they
mark again just before the push they precede.

**Data versions written under a behavior lock (swamp-club#3146).** Concurrent
runs of one serve process share its sync service, so another run's push can
clear the marks of a version a step just wrote, and a pull (another run's
step-start pull, or the poller) can put the remote's older `latest` marker back
over the step's unpushed one. Both lost versions silently. The lock's push now
publishes what the work under it wrote and checks it landed:

- Each step and method run reports the data versions it wrote: the step's
  saved artifacts, the versions a failed in-process method left
  (`error.dataHandles`), and those a worker wrote before its dispatch failed,
  which the data plane records per dispatch and the dispatch error carries as
  `writtenVersions`. The list reaches the lock's push in process only
  (`StepLockResult.flush(written)`, `ModelLockResult.pushWritten`, and
  `ModelMethodRunDeps.onWrittenVersions` for method runs), never the event
  stream.
- Before each push, per data name, the highest written version still on disk
  has its `latest` marker moved forward again if a pull reverted it
  (`UnifiedDataRepository.reassertLatestVersion`, never lowering it), and its
  version directory and marker are staged again, after the write, so a commit
  that cleared the earlier marks cannot drop them. A version deleted, garbage
  collected or rolled back on purpose is skipped.
- After the push, while the behavior lock is still held, the push reads the
  version's `metadata.yaml` and the `latest` marker back with `fetchContent`. If
  either is missing or behind it repeats, up to `PUBLISH_ATTEMPTS` rounds, then
  fails with `UnpublishedDataVersionError`. A step or method run that already
  failed keeps its own error and logs this one; a serve method run, which
  answers its client before it pushes, logs it. A read that fails or times out
  leaves the push unverified, with a warning, rather than failing work whose
  push succeeded. The reads run eight at a time. A namespaced datastore whose
  root data is still migrating pushes nothing on the first round and converges
  on the next, because each round marks again. A sync service without
  `fetchContent` gets one unverified round.

What stays exposed until the S3/GCS extensions clear only the marks a push
handled and stop overwriting paths with a pending mark:

- In serve and in a CLI workflow run (swamp-club#3860), the run lanes keep a
  run pull out of every run push, so a pull can no longer revert a marker,
  locally or on the remote, after a push verified it. Two processes sharing one
  cache (a CLI next to serve, or two CLI runs) are not covered: there a pull can
  still do both.
- Run records, evaluated definitions, output records, definition YAML and
  appends to an existing version can still be reverted locally by an
  overlapping pull; only data versions are verified.
- A published version a peer's GC or a 404 cleanup drops from the remote index
  can be deleted locally by a pull despite a directory mark, and the push then
  treats it as removed on purpose.
- A worker data-plane request still running when a failed dispatch's bounded
  wait (`DISPATCH_WRITES_SETTLE_TIMEOUT_MS`) expires is not reported.

**Writes outside a hooked repository.** Some serve mutations write cache files
that no hooked repository covers. Each marks exactly those files, by path, after
writing:

- The extension handlers (`extension.install`, `pull`, `rm`, `update`) change
  the config-tier lockfile inside a managed lockfile transaction, which stages
  exactly the lockfile into the root unit of work it opens for each run (the
  handlers themselves run outside any root) and pushes at that root's
  checkpoint under the datastore global lock (see
  [Extension commands and the chicken-and-egg](#extension-commands-and-the-chicken-and-egg)). Serve still
  writes extension sources to the repo-local pulled-extensions root
  (swamp-club#2612).
- The serve startup migration moves grant and server-token definitions from
  `models/` to `auto-definitions/` on disk, and marks each moved file.

Without managedConfig, the vault config is repo-local and the hook drops the
vault config repository's mark (rule 5). The extension handlers do not push at
all then, since nothing they write is in the cache. Handlers that never write
into the cache do not push:
`vault.put`, `vault.annotate` and `vault.delete`. Secrets and annotations live
in the always-local `.swamp/secrets`, and vault audit entries go to the
repo-local `.swamp/audit`.

Mark files, not shared directories. A directory mark makes the scoped walk
delete remotely every index entry under it that is missing locally. That
includes files another serve instance pushed that this one has not pulled yet,
and definitions a partial startup pull left missing. A directory mark is safe
only for a tree the mutation itself owns and has just written, such as a data
item's folder.

The CLI extension commands follow the same rule. `extension pull`, `update`,
`rm` and `install`, search install, `repo upgrade` and
`doctor extensions --repair` run their lockfile change in a managed lockfile
transaction, which stages the config-tier lockfile by path into its root and
pushes it at the root's checkpoint, bounded by the datastore's sync timeout,
instead of the bulk mark that
`runManagedConfigMutation` stages. It publishes only when the lockfile changed
or an earlier publish is still pending. An extension that keeps its dirty set in
memory still walks the whole cache on a fresh process (rule 4), so "exact
paths" means the marks sent, not the objects the extension compares. The
lockfile is uploaded either way.

`integration/datastore_sync_rules_test.ts` enforces this at build time:

- Repositories that stage typed changes must give every `bulk` change a
  non-empty reason, and their bulk changes are pinned (none today). A guard
  pins the `notifyDirty` definitions under `src/infrastructure/persistence/`
  to an empty list, so no repository goes back to an untyped mark.
- Another rejects any bare `markDirty()` call in `src/serve` and
  `src/cli/commands/serve.ts`. It matches the `.markDirty()` and
  `.markDirty?.()` forms on any receiver, and names the top-level function that
  makes the call.
- A third checks a pinned list of CLI extension writers. None may call
  `pushManagedConfigChanges` or `runManagedConfigMutation` (a bulk mark), or a
  per-path publish helper that skips the fetch, and each must run its change in
  `withManagedLockfileTransaction(createManagedLockfileTransaction(...))`.
  A fourth requires serve's extension handlers to do the same and not push
  after the change (swamp-club#2838).

Every serve mutation handler that changes the cache must call `pushChanged()`
after the mutation. The data-domain handlers (`data.delete`, `data.rename`,
`data.gc`, `data.prune`, `run.gc`) push in a `finally`, so a cancelled or failed
request still pushes what it already changed locally. `markDirty` only records dirty state. Until a
push runs, the remote keeps the old objects, and the next poller pull restores
anything deleted locally (swamp-club#2240).

**The mutation and its push are one unit.** A delete is two steps: remove the
file from the cache, then `pushChanged()`. The push picks delete or upload by
checking the file on disk (rule 2). A poller pull between the steps puts the
file back, so the push re-uploads it and the delete is silently undone
(swamp-club#2247). Serve closes this window with the **sync gate**
(`src/serve/sync_gate.ts`), an in-process FIFO read/write lock with one
exception: a login mint's shared hold goes ahead of queued waiters.

**Runs sync under the gate too.** Serve shares one sync service instance across
pollers, handlers and runs, and a pull prunes index entries whose objects were
missing from a listing it took earlier. A run push that commits entries into
that shared in-memory index while a poller's listing is in flight gets its new
entries pruned, and the pull CAS-writes the pruned shard. The objects stay in
the datastore, but the index no longer lists them (swamp-club#2405). So every
run push holds the gate as well.

The gate has two modes:

- **Exclusive**, held across:
  - a whole mutating handler, at its dispatch site in `connection.ts`
    (`withSyncGate`);
  - the login mints in `device_auth_handler.ts` (device flow and
    `/auth/exchange`) when the datastore does not declare `pathScopedPush`, and
    their fallback push when a push of their own paths fails;
  - the worker GC cycle in `worker_gc_service.ts`: the whole worker prune and
    its push as one unit, then each bookkeeping reap batch (up to 100 ended
    step leases and pending dispatches, `bookkeeping_gc.ts`) with its push as
    its own unit, releasing the gate between batches so waiting runs are not
    held behind a large first reap;
  - the push of worker records written outside a run (an enrollment, a
    departure, or a record the gateway restored after a pull), in
    `worker_gateway.ts`;
  - each poller's pull (`gatedPull`).
- **Shared**, held by every run push and step-start pull (`withSharedSyncGate`):
  each step's behavior-lock pull and flush push (serve passes
  `acquireModelLocks` a `wrapSync` hook, normally through `createStepLockHook`),
  and the post-run and post-resume pushes of `workflow.run`, `workflow.resume`,
  `model.method.run`, scheduled, webhook and auto-resumed runs. Shared holders
  exclude poller pulls and handler mutations but not each other, so fan-out
  workflows keep their parallel uploads. The `wrapSync` hook covers only the
  sync calls, never the behavior-lock wait.
- **Run lanes** inside the shared mode (`RunSyncLanes`, swamp-club#3146): run
  pulls and run pushes exclude each other, first come first served, while
  holders of one lane run together. Without them a step-start pull that read
  the remote's older `latest` marker before another run's push committed wrote
  it over the local marker after that push had verified it, and the next upload
  of the marker published the older version again. A lane wait degrades like
  the gate after `GATE_WAIT_TIMEOUT_MS`. A behavior lock's last publish attempt
  runs alone: `wrapSync` is called with `push-alone` and serve takes the
  exclusive mode (`withRunSyncGate`), so a run whose earlier attempts other
  pushes undid still publishes under heavy fan-out.
- **Login mints, shared and ahead** (`withLoginMintSyncGate`, swamp-club#5584):
  with a datastore declaring `pathScopedPush`, a login mint takes the shared
  mode in the push lane ahead of queued waiters and pushes only its token's
  definition file and data folder. It runs alongside run pushes, never
  alongside a pull, so a sign-in no longer waits for workflow pushes to drain.
  It still waits for an exclusive holder. Only one batch of login mints passes
  queued waiters at a time: a login arriving while another holds the gate this
  way waits in turn. A queued waiter is so delayed by at most one batch, each
  bounded by the push timeout. A fitness test pins the login
  mints as its only callers.

The fitness test in `integration/serve_deps_rules_test.ts` fails the build if a
serve function pushes outside the gate: a raw push outside a
`withSharedSyncGate` span in a function not gated at dispatch, or an
`acquireModelLocks` call without `wrapSync`. The only exemptions are pinned in
`UNGATED_PUSH_HANDLERS`: startup hydration and the gate's own plumbing.
`createStepLockHook` and `executeWorkflowWithLocks` take the gate as a required
parameter, so the compiler also catches callers outside `src/serve`, such as the
scheduler in `src/cli/commands/serve.ts`.

**A CLI workflow run gates its own steps (swamp-club#3860).** The steps of one
`swamp workflow run` or `swamp workflow resume` share that command's sync
service, so the same undo happens inside a single run: a parallel step's commit
clears the marks another step just staged, and before #3860 nothing kept the
step's last publish attempt apart from its siblings. Each command now builds its
step lock hook with `workflowStepLockHook` (`src/cli/commands/workflow_run.ts`),
which creates one gate per command and passes it to `createStepLockHook`. A
run's steps take the shared mode in their lanes, and a lock's last publish
attempt takes the exclusive mode, as in serve. The gate is per command, so two
CLI processes on one repository still do not exclude each other. A fitness rule
in `integration/serve_deps_rules_test.ts` pins that every CLI step lock hook is
built this way. Since the last attempt normally runs with no other sync in the
process (a gate wait that times out goes ahead ungated),
`UnpublishedDataVersionError` names the likely causes left: another swamp
process using the repository, or a datastore that did not keep the files.

Six properties of the gate are easy to misread:

- **Not reentrant.** Acquiring it inside an exclusively gated handler waits on
  itself until `GATE_WAIT_TIMEOUT_MS`. A second fitness rule forbids a
  dispatch-gated handler from taking the shared mode or building a step-lock
  hook. `workflow.approve` launches auto-resume detached and never awaits it.
- **Lock order: behavior lock before gate, never the reverse.** A run step holds
  its behavior lock while it waits for the gate. That is safe only because no
  gate holder ever waits on a behavior lock: no dispatch-gated handler takes
  one, and libswamp takes no datastore locks. Keep it that way.
- **Handlers wait for run pushes.** Exclusive handler mutations also wait for
  run pushes already in flight, so a long upload can delay an admin mutation.
- **What is still not covered.** An overlapping poll can still restore data a
  run's version GC removed, because the gate covers the run's push, not the
  whole step. Pushes are not globally serial either: shared holders run
  concurrently, as extensions have had to tolerate since swamp-club#2235.
- **In-process only.** It does not cover HA peers: another instance's dirty
  path can still re-upload what this one deleted. The cross-process
  `DistributedLock` covers the CLI flush path, not serve pushes. This includes
  the worker GC: a peer whose cache still holds a reaped lease or dispatch can
  re-upload it on its first full-walk push after a restart (`markDirty` rule
  4). The record is still ended, so the next reap deletes it again.
- **Waits are bounded, in different ways.** A request cancelled while queued
  still mutates. The cancel signal is not passed to the gate acquisition,
  because a rejected acquisition would leave the client with no response frame,
  so the handler runs and then reports `cancelled` from its own abort check. A
  handler mutation or run push waiting longer than `GATE_WAIT_TIMEOUT_MS`
  proceeds without the gate and logs a warning, so a stuck holder falls back to
  the pre-gate path instead of stalling the server. A poller never falls back:
  it skips the cycle, so the pull side of the race never runs ungated. Runs wait
  on a poller only during its escalated cycle, and only for as long as the
  pushes already ahead of it (at most `GATE_WAIT_TIMEOUT_MS`).

**Sync is not a content-integrity tool.** The fingerprint detects index changes,
not per-file corruption. A damaged cache file (bit rot, a truncated write after
a crash) can pass the fast path if the index is unchanged. Integrity is the
verifier's job: use `DatastoreVerifier.verify()`, or `rm -rf` the cache and
re-pull.

### v3 domain model (datastore rework Phase 3)

v3 replaces "write a file, mark it dirty, push later" with explicit commits. A
single writer records each commit in `commits.db`, and content is stored as
immutable, content-addressed chunks. The CLI's embedded datastore service is
the writer in solo mode, and the elected `swamp serve` leader in team mode.
swamp-club#3233 adds the domain model this builds on, in
`src/domain/datastore_v3/`. It is pure, in-memory domain code, and nothing in
production imports it yet: `integration/datastore_v3_rules_test.ts` pins its
importers to an empty list. It is a bounded context of its own, beside
`src/domain/datastore/`, because it builds on the `models`, `data` and
`workflows` contexts, and those already import `datastore`: inside it, the
model would close three context cycles
(`integration/architecture_boundary_test.ts`). swamp-club#3236 adds the
commit store (see "v3 commit store" below), swamp-club#3237 the chunk store
("v3 chunk storage"), swamp-club#3240 the commit-log unit of work ("v3
commit-log unit of work") and swamp-club#3239 the read model ("v3 read
model"), all dormant. The opt-in is a later issue.

**Ubiquitous language.**

- **Partition**: the storage of one aggregate instance. Consistency between
  partitions is eventual.
- **Commit**: one transaction on one partition. Its ops apply together or not
  at all.
- **seq**: a partition's commit counter. It has no gaps: a partition accepts
  only its current seq plus one.
- **Intent**: the domain operation an op performs (`data.save`,
  `grant.revoke`, …). Serve authorises on the intent, never on the path.
- **Op**: one change in a commit: `put`, `tombstone`, `data-version` or
  `lease`.
- **Record key**: the namespace-relative path an op projects to, in today's
  cache layout. It is used only to materialise real files.
- **Blob**: content stored as chunks, referenced by `{ sha256, size }`, plus
  `parts` when it spans more than one chunk.
- **Chunk**: an immutable piece of content addressed by its SHA-256.
- **Fence**: a lease's monotonic number. A writer whose fence is stale loses.
- **txnId**: the id a commit's group keeps from when it forms: its commit
  outbox entry's key. A retry carries the same one, so the commit lands once.
- **High-water mark**: the greatest version a data name ever recorded or
  removed. It never decreases, and it is the floor for new versions: a v3 write
  allocates above it (swamp-club#3532).
- **Removed versions**: the versions a versioned `data.delete` or `data.gc`
  tombstone removed, recorded or not, kept per name as merged ranges. None is
  ever recorded again (swamp-club#5940).
- **File access**: what a put records about its file besides the bytes
  (swamp-club#3693): `executable`, `private` or `private-executable`, absent
  for a plain file. See "What a materialised file keeps".
- **Step start** (`StepStart`, swamp-club#4319): a run's small record that a
  step began: its job, step and start time, under
  `workflow-runs/{workflowId}/starts/{runId}/{digest}.yaml`. It commits on its
  own, before the step runs.
- **Start journal**: a run's committed step starts. Recovery reads it with the
  run's record, so a step it shows started never reads as `pending`.
  `workflow history get` and `workflow cancel` read a running run's journal
  too, and show such a step `running`.
- **Published start** (swamp-club#6492): a step start that, with everything its
  run committed before it, the replica holds and a takeover restores. On a
  replicating datastore a step serve runs works only once its start is one.

**Partitions are aggregates.** A partition key is built only by
`partitionOf()` (`partition_key.ts`) from the identity of the aggregate it
stores. A fitness rule rejects partition-key literals anywhere else.

| Aggregate | Partition key | Contention |
|---|---|---|
| `Model`: data names and versions, outputs, the evaluated definition. Grants, groups, server tokens, enrollment tokens and workers are behaviors of their `swamp/*` types. | `model--{type}--{modelId}` | Real: a lease (Phase 5) |
| `WorkflowRun`, with its jobs and steps | `run--{workflowId}--{runId}` | None: each run gets a new id |
| `Definition`: a behavior, workflow or vault under managed config, with its evaluated workflow | `config--{model\|workflow\|vault}--{name}` | Real: optimistic concurrency (`expect`) |
| The managed-config extension lockfile | `config--lockfile--upstream_extensions` | Real: optimistic concurrency (`expect`) |
| `AutoDefinition` | `definition--{id}` | None: each gets a new id |

Content chunks contend with nothing, because a chunk's identity is its
SHA-256.

**Ops and the commit envelope.**

- **`Commit`** (`commit.ts`) carries:
  - `v: 3`, the `seq`, the partition and the namespace;
  - the `txnId` and the writer (`host`, `pid`, `instance`);
  - optional `executedAt`, `clockOffsetMs`, `principal` (set by serve only)
    and `fence`;
  - `at`, and between 1 and `MAX_COMMIT_OPS` (10,000) ops.
- **Ops** (`op.ts`) are built by factories, never as literals.
  - **`put`** carries a `BlobRef` or up to 8 KiB of inline content, as
    canonical base64. `putOp()` computes the SHA-256 of inline content. The
    serialized form leaves that digest out, and `Commit.fromJSON` recomputes
    it, so a stored digest can never disagree with its bytes.
  - **`tombstone`** names one key; there are no prefix tombstones.
  - **`data-version`** carries the version's `DataMetadata`, and is allowed
    only in a model partition.
  - **`lease`** carries a holder and a fence.
- **The intent's partition.** Every `put` and `tombstone` intent must belong
  to the commit's partition (`intentPartition`).

**The partition's rules.** `Partition.append` (`partition.ts`) keeps these.
It is synchronous, and a refused commit leaves the partition unchanged:

- **Partition, then duplicate.** A commit for another partition is refused
  first. A commit whose `txnId` the partition holds is then a no-op, checked
  before seq, so a retry of a commit that landed is harmless even though its
  seq is now behind. Identity is the txnId alone: the payload is not
  compared.
- **seq has no gaps.**
- **Fences never go down.** A commit whose fence is below the partition's
  highest is refused (`stale-fence`). A lease op carries a model lease's
  fence, counted per partition apart from the writer's (swamp-club#4121): one
  below the partition's lease fence is refused (`stale-lease`), and the two
  never compare. Once a partition has seen a
  fence, a commit without one is refused too (`unfenced`), so a writer cannot
  slip past fencing by leaving it out. Every v3 writer holds a fence: the
  writer lease under `_control/writer/` carries it in solo mode
  (swamp-club#3359, **v3 writer lease**), and the leader lease in team mode
  (swamp-club#3234,
  `design/enablers/datastore-litestream.md`). Only a partition that has never
  seen a fence accepts an unfenced commit.
- **`expect` must hold.**
  - `put` with `expect: "absent"` creates only.
  - `put` with `expect: { sha256 }` edits the version it was loaded from.
  - `tombstone` with `expect: "present"` removes only a record that exists.
  - Ops in one commit see each other's effects in order.
- **A data version is recorded once** (swamp-club#3250 and swamp-club#3532;
  they replaced "data versions only grow" from swamp-club#3233).
  - A `data-version` op's version must not be live for its name, or the
    commit is refused with `version-live`: two writers claiming the same
    live version are refused.
  - Nor may it be a version a versioned `data.delete` or `data.gc` tombstone
    removed, or the commit is refused with `version-reused`, so one version
    number never names two contents, even on a clone that pulled the old one.
    Such a tombstone adds its version to the name's removed versions and
    raises the name's high-water mark to it whether or not the version was
    ever recorded, so a commit staged before another writer removed the
    version cannot record it after (swamp-club#5940). Snapshots keep the
    removed versions (as `removed` ranges, absent when none, so older
    snapshots still restore); a snapshot written before swamp-club#5940
    holds no mark for a removal of a version never recorded. The field came with
    `commits.db` schema 6: a swamp at schema 5 would reject it as unknown
    and call the store corrupt, so it refuses the store as newer instead
    (`datastore_v3_schema_newer`). Every checkout of a v3 datastore upgrades
    together.
  - Versions may still arrive out of order: parallel writers of one name,
    and a deferred version promoted after a higher one committed, record a
    version below the high-water mark that was never recorded or removed.
  - A rebuild, and a serve follower applying its leader's commits, replay them
    without the `version-reused` check: a store written before it may hold a
    reused version, and its commits were accepted under the rules of their time.
    Every other rule still applies.
  - The one exception is an append: a `data-version` op may re-record a live
    version when a `data.append` put for that name and version comes earlier
    in the same commit. Each such put lets one op through, so a save of a
    live version ahead of an append in the commit is still refused. Its
    metadata (the new size) replaces the version's. The append's
    `metadata.yaml` put carries `expect: { sha256 }` of the metadata it
    replaces, so a version another writer recorded under the same number
    refuses the append (`expect-failed`) instead of being overwritten.
  - A tombstone whose intent is `data.delete` or `data.gc` with a version
    removes that version. A delete of a whole name lists each version it has
    seen as its own versioned tombstone, so a version written concurrently
    survives. A version-less `data.delete` is only for keys that carry no
    version (the latest marker, the name directory).
  - A rename is one model-partition commit: a `data.rename` put, a
    `data-version` op for the new name, and a `data-version` op for the old
    name's marker version (the version carrying `renamedTo`), which is not
    live.
  - Each name's latest is its greatest live version, so exactly one latest
    per name holds by construction. The partition reads names and versions
    from intents and metadata, never by parsing a record key.

**Decisions.** The commit store, the chunk store and the opt-in build on
these.

1. **From staged changes to commits.** A path alone cannot become a commit:
   the commit needs the intent serve authorises on and the content the
   partition records. Repositories on a v3 datastore stage typed changes
   (`TypedChange`: a partition and an op, or a partition and a put whose
   content the unit stores at commit) through `CommitLogUnitOfWork`
   (`commit_log_unit_of_work.ts`). It is a sibling port that extends
   `UnitOfWork` with `stageOp`, `stagedOps` and `checkpoint`. `StagedChange`,
   its callers and the legacy adapter are unchanged.
2. **How a commit-log unit claims a repository context.** Before
   swamp-club#3240 `signalChange` staged into the ambient unit only when
   `legacyUnitOfWorkTarget(uow)` was the repository's own hook, which
   recognised legacy units alone. A binding registry (`UnitOfWorkBinding`)
   generalises it: each adapter binds the units it builds to the hook of the
   context they serve, and `signalChange` asks the registry. The legacy
   adapter becomes one registrant and the commit-log adapter another.
3. **Unscoped writes are refused on v3.** On v2, a hooked write outside every
   unit still marks the hook (route 2 in `signalChange`); its removal is
   deferred. A v3 datastore has no such fallback, so the commit-log adapter
   refuses a write outside a unit rather than drop it. That includes a hooked
   repository write inside the CLI's managed-lockfile root, which is bound to
   the transaction's own hook (swamp-club#3192), so such a write would count
   as unscoped. The lockfile's own write is a typed `lockfile.write` op in
   that root.
4. **Abandon discards.** A legacy unit's changes have already reached the
   hook, so it flushes on abandon. A commit-log unit discards its staged ops
   instead. Content it already wrote as chunks stays as unreferenced chunks,
   which chunk garbage collection reclaims; a chunk is never referenced
   before the commit that names it lands.
5. **Run outcomes.** A workflow run's unit commits its partitions when the
   run ends `completed`, `failed`, `suspended` or `cancelled`:
   - a suspended run must be durable to resume;
   - a cancelled or failed run's record is its outcome.

   A unit ended by a throw or an early stop discards, except a `completed`
   stream followed by `return()`, which counts as success. A use case that
   reports an `error` commits since swamp-club#3279, which reversed this
   part of the decision: a failed method run reports one, and v2 publishes
   its record. The risk is that a half-updated aggregate, such as a run
   record a persistence error left `running`, becomes durable history, as
   v2 publishes it. `completed` is
   the status `WorkflowRun` records as `succeeded` (swamp-club#3257). An
   `interrupted` run does not commit through its own unit: the run's unit
   never ends that way, since shutdown and the reapers record it from
   another path.

   Since swamp-club#3587 the run also checkpoints as it saves its record
   (decision 6), so a run is committed up to its last checkpoint and
   only the writes after it are discarded: by an early stop, a throw, a
   refusal or a crash. A run whose consumer stops before an outcome
   therefore stays committed as `running`, as v2 leaves its file; serve
   lives on after a client disconnects, so such a run is settled when
   serve restarts, as on v2.
6. **Checkpoints.** `checkpoint()` commits each partition touched so far, in
   the order of decision 7, and keeps the unit open. Later changes to the
   same partitions go into later commits. A workflow run checkpoints as it
   saves its record (`WorkflowRunCheckpointer`, swamp-club#3587): a save
   checkpoints at once when the run's record last committed more than two
   seconds ago (`RUN_CHECKPOINT_INTERVAL_MS`), and otherwise one trailing
   checkpoint starts when that interval ends, so the latest save lands within
   about two seconds and a crash loses at most that much of the run. The
   interval runs from the later of the last checkpoint and the open unit's
   last flush, a step's batch included (`lastCheckpointAt`, swamp-club#4574),
   and a trailing checkpoint whose wait sees a newer flush waits on from it. A
   step start alone does not move it: it commits the start, not the record. A step's
   start is never left to that pace (swamp-club#4295, swamp-club#4319): a
   crash must never leave a step that may have run recorded as `pending`,
   which `workflow recover` would run again without asking. So a run's move
   into running (its create, a resume, a recovery, a nested child's create)
   commits that run's own record at once, and then the starts of the steps
   running together commit together, one `StepStart` per step in a single
   commit of at most 256, before those steps run: a job's parallel steps are
   all running when the first of their starts is saved, and one commit each
   would reach serve one at a time (swamp-club#5089). The run's event loop begins
   that save and asks for the step's next event meanwhile, so a behavior's
   step sends its lock request while its start commits; the method waits on a
   pending-start promise (by run, job, step and `forEach` iteration) until the
   start is recorded, and a step whose start fails releases the lock it took
   (swamp-club#4574). Parallel steps wait the same way: the merge drives each
   stream eagerly, so without it a parallel step could run before its start
   landed. `step_started` is still yielded only once a save holding it landed. A
   team-mode run saves its workflow-scope reports under the workflow's lock
   (swamp-club#4567); a top-level run that has ended stages its final record
   naming them before that lock's flush, so one batch carries the reports, the
   record and the lease's end, and the record's own save after it, told those
   bytes were committed, stages nothing when they are unchanged
   (swamp-club#4574). Any other save stages, since a file can be ahead of its
   last commit after a dropped unit. A flush that fails withdraws them, and the record
   commits on its own, naming none. The lock is taken only when a
   workflow-scope report will run or fail (a required report still unresolved
   saves an error artifact), so `--skip-reports` with none required takes none;
   its wait stops when the run is cancelled; and a CLI run's report lock has
   no lease-lost cancel, so a lapse of its lease fails the reports alone: the
   refused save is acknowledged once the record names none of them, and the
   run keeps its result and exit code (swamp-club#4578). Both are direct appends of
   one op (`appendNow`): they never flush what the open unit has staged, so
   a start costs the same whatever the size of the run's record, and never
   waits behind a paced upload of it. Recovery reads the start journal with
   the record: a step the record shows `pending`, does not hold yet (a
   `forEach` iteration a paced save added), or holds from an older start,
   reads as `unknown`. A step that ends while a sibling still runs stays
   paced, so recovery may ask about a parallel step that had already ended;
   that is the safe direction. Where serve runs the workflow on a replicating
   datastore, the journal also takes each step's end, holding what the record
   says of that step, its outputs included (swamp-club#6492): a start is
   published there before its step works, and without the ends before it a
   finished step would look cut off. Committing the whole record instead stored
   538 MiB for 500 steps, against 7 MiB. An end names the attempt it belongs to,
   compared for equality and never by time, so a step a resume reset is not
   taken as ended. The whole record is committed instead for a step that ran a
   nested run, whose own last record may still be staged, and for one whose
   record holds a vault reference, which only the record tells from the same
   text. An older swamp refuses an entry with an end and counts the step as cut
   off, as before. A forwarded commit may not carry one. Once the
   run's last record is committed its ends are removed, also those of a process
   that died, and compaction frees their space. Starts are never removed during a
   run: a removal staged with a record save could land without that save. A
   recovery's reset withdraws the start of a step it resets only once the
   committed record already shows that step settled, and a run's starts go
   with the run (delete, gc, retention). A start whose append fails is
   retried within the same bound as other v3 commits, on network, unreachable
   and seq-gap failures; a refusal is never retried. If it still cannot land,
   or the datastore refuses it, the step goes back to `pending`, which is
   true, no further step starts (queued steps and cleanup steps included),
   and steps already running finish. A start that could not reach serve or
   storage fails the run with the commit-unreachable code (exit 75), and the
   error says `workflow resume` when the failed record committed, and
   `workflow recover`, then resume, when it did not. A start or record the
   datastore refused fails the run with the refusal's own code (serve's
   `forbidden`, say) and message, and no outage advice, since retrying meets
   the same refusal. On the bench, 1,000 instant steps
   store 4.29 MiB of chunks with starts, as paced, against 2,149 MiB when each
   start committed the whole record; each start adds about 1.5 KiB to the
   commit log. A real sequential 1,000-step `forEach` took 324 to 325 ms per
   step on a filesystem against 323 to 327 ms paced, storing 105 to 115 MiB
   against 87 to 106 MiB, and 336 to 339 ms per step on an emulator S3 bucket
   against 339 to 341 ms, storing 76 to 90 MiB against 77 to 99 MiB. The
   spread is how many paced whole-record checkpoints happen to land, which the
   starts do not change. A serve that does not take starts (an older one) names no
   `step-starts` feature in its replies, and its members commit each start as
   the whole record, as before. Two windows stay, as on v1: a reader sees the
   staged record before it commits, and a step of a level with two or more
   jobs, whose stream is drained eagerly, starts its method while its start
   commits, so such a step can run though its start never lands. One per save
   would store the whole record each time, and the record grows with every
   step: a 200-step run stored 80 MiB of chunks instead of 0.86 MiB
   (`scripts/bench_v3_workflow_checkpoint.ts`). A checkpoint
   (`checkpointFrom`) hands what the run's open units have staged up to the
   root, and the root checkpoints. Each staged batch is whole, so a
   checkpoint never splits a record; a batch a step still running has
   staged commits with it, as its file is on disk on v2, and that step's
   record says `running`.
7. **No atomicity across partitions.** Each partition commits on its own. A
   workflow run that writes several behaviors commits the data partitions
   first and the run record last, so a run record never names data that has
   not landed. A refused data partition holds the run record back until the
   run is saved again with the steps that wrote it failed ("Run records and
   refusals" in "v3 commit-log unit of work", swamp-club#3257).

**Decisions found while building the model.**

- **Key encoding.** The type and name segments are percent-encoded, keeping `@`:
  `model--swamp%2Fgrant--<id>`. Ids are lowercased, so one aggregate never
  splits into two partitions by letter case. A normalized behavior type keeps
  `/` and `@`, and a definition name may hold `/` (scoped `@collective/name`) or
  `--`, so flattening `/` to `-` would give `a-b/c` and `a/b-c` one key.
  `partitionOf` takes a `ModelType` and uses its normalized form, so every
  spelling of a type gives one key. `@swamp/grant` and `swamp/grant` are
  distinct normalized types, and so distinct partitions, as their paths are
  today.
- **No ULIDs.** Every id swamp generates is `crypto.randomUUID()` (UUID v4,
  122 random bits), which already cannot collide, and the run, workflow and
  data id schemas require a UUID. A partition orders its commits by seq, so
  ids need not sort by time. `WorkflowRunFactory`, `DefinitionFactory` and
  `ModelOutputFactory` (`identity_factories.ts`) reuse that generator.
- **Version numbers never go back** (swamp-club#3532). swamp-club#3250 let v3
  follow v2's allocation, `max(existing) + 1` on disk, which reused a number
  after `delete(name)`, `data prune`, retention or a top-version delete, and
  let a writer behind on catch-up re-create a deleted version. Allocation now
  reads the floor from the commit store, which is current under the writer
  lease: `max(versions on disk, the name's high-water mark, the greatest
  version this process handed out) + 1`, with the `mkdir` claim as before.
  The in-process part covers versions staged but not committed yet (in the
  same unit, a sibling unit or a deferred write). The seam is the unit's
  version-floor source (`versionFloorSource`), found the way `stageTyped`
  finds its stager, so hookless repositories reach it too, and
  `CommitSink.dataHighWater` reads the mark, rebuilding a partition another
  process changed. Out-of-order arrival stays legal, and `version-reused`
  backs the allocation up.
- **Aggregate-specific rules stay with their aggregate.**
  - A partition sees op content as opaque bytes.
  - `WorkflowRun` keeps its own status-transition and step-ownership rules
    and enforces them before it builds ops.
  - Admin-only changes to grants and groups are enforced by serve, which
    authorises on the intent.
- **Renames span two partitions.** A definition partition is keyed by name,
  because the files are laid out by name and `expect: "absent"` on the name
  catches concurrent creates. A rename (vault edit can rename) is two
  commits, in order:
  1. a `definition.rename-to` put with `expect: "absent"` in the new name's
     partition;
  2. a `definition.rename-from` tombstone with `expect: "present"` in the old
     one.

  A crash between them leaves both names until a repair. Readers resolve the
  definition by its id.
- **The lockfile is a partition.** The managed-config extension lockfile is
  datastore-synced today and has real contention, so it is a single-instance
  partition written by `lockfile.write` under optimistic concurrency.
- **What stays outside the commit log.** These writes get no intent, because
  the datastore never syncs them:
  - bundles and pulled extension sources (`ALWAYS_LOCAL_SUBDIRS`,
    swamp-club#2612);
  - the repo marker and datastore config;
  - sources;
  - vault secrets, which go to the vault provider;
  - control-plane store keys (signal waits, heartbeats, webhook state, and
    serve's audit events);
  - the stream directories `audit/`, `telemetry/`, `logs/` and `files/`, and
    run logs, which stay repo-local (swamp-club#3278, "v3 stream
    directories").
- **Authorisation requirements for the serve wiring.** Serve authorises each
  forwarded op on its intent, and these bindings are enforced by
  swamp-club#3915 ("Team mode: serve's datastore API" below), against the
  write-path audit that the staging gates run:
  - **Key to aggregate.** A put's or tombstone's record key must fall under
    the projected paths of its intent's aggregate. Otherwise a principal
    allowed to save data on one behavior could write any other aggregate's
    file, such as a grant's. Since swamp-club#3256 the binding also covers
    ownership: the read model keeps a file whose newest live put is
    another partition's (a same-key rename), so a principal who could put
    at another aggregate's key could also stop that aggregate's tombstone
    from removing the file in every checkout.
  - **Definition kind and behavior type.** A managed-config definition intent
    names its kind and name, not its behavior type
    (`config--model--{name}`), so same-named definitions of two behavior
    types share one partition. Their record keys differ by type directory,
    so the records never collide, but serve cannot tell the two apart when
    it authorises an intent. The binding must take the type from the key or
    add it to the intent.
  - **Op kind to intent kind.** Which intents may ride a tombstone, and which
    a put, is not a simple verb split. A versioned `data.delete` rewrites the
    name's latest marker (a put), a definition delete keeps a file that
    another entity shares (a put), and `grant.revoke` writes a new grant
    version (a put). The table comes from that audit.
  - **`data-version` ops.** These carry no intent, so they must be tied to a
    `data.save`, `data.append` (or rename) intent for the same name and
    version in the same commit, or get an intent of their own.
  - **`lease` ops.** These carry no intent either. Only the lease machinery
    (Phase 5) may write them; a client-forwarded commit carrying one must be
    refused.
- **The stream directories.** `audit/`, `telemetry/`, `logs/` and `files/`
  are in `DEFAULT_DATASTORE_SUBDIRS`, which swamp-club#3233 read as "synced
  today", with an open requirement that the opt-in give them a v3 home.
  swamp-club#3278 found that nothing writes them through the datastore, so
  they stay repo-local on v3, as on v2 ("v3 stream directories").

### v3 chunk storage (`storage/1`)

swamp-club#3237 adds where v3 content lives: the `storage/1` contract that a
datastore extension implements, the core chunk store built on it, a
filesystem reference implementation and a conformance suite. All of it is
dormant until the v3 opt-in. `integration/datastore_v3_rules_test.ts` pins
importers of the filesystem storage, and production calls of a provider's
`storage()`, to empty lists. The chunk store sits in `src/domain/datastore_v3/`,
so the rule that keeps that model dormant covers it too.

**Ubiquitous language.**

- **Storage**: a backend's `storage/1` implementation (`DatastoreStorage`,
  `src/domain/datastore/datastore_storage.ts`), returned by the optional
  `DatastoreProvider.storage()`.
- **Chunk store**: the core domain service (`ChunkStore`,
  `src/domain/datastore_v3/chunk_store.ts`) that cuts content into chunks,
  uploads them, and reads them back verified.
- **Part**: one chunk of content stored as several, listed in its `BlobRef`.
- **Storage namespace**: the repository's namespace slug, or `_default` for an
  unnamespaced datastore: one whose commits carry the empty namespace (`""`
  in `commits.db`), whether a solo repository or a team datastore served with
  no namespace. No slug can start with `_` (`NAMESPACE_PATTERN` in
  `src/domain/data/namespace.ts`), so the two cannot collide.
- **Torn chunk** (swamp-club#3617): a chunk stored with fewer (or other)
  bytes than its size, as a crash leaves a file whose rename reached the disk
  before its content. On a storage that reads sizes it counts as missing.
- **Chunk barrier** (swamp-club#3617): what makes a commit group's chunks
  durable before the commit is prepared or appended: the file syncs of its
  new chunks, their renames, then the directory syncs that make the names of
  every chunk it names durable (the **chunk directory barrier**).
- **Chunk batch** (swamp-club#3617): the chunks one commit group stores or
  names (`ChunkBatch`, from `ChunkStore.beginBatch`), given one chunk
  barrier together.

**The contract.** v3 keeps commits in `commits.db`, which Litestream
replicates with its own clients, so object storage holds chunks and nothing
else. The contract is therefore chunk-shaped, not a general byte store. An
extension implements one small, verifiable thing, and it can batch `has`. The
contract also leaves `list` and the refresh to the extension. Every method
takes an `AbortSignal` and must reject when it aborts.

| Member | Purpose |
|---|---|
| `contract` | `"storage/1"`. The chunk store refuses any other value. |
| `capabilities()` | `{ maxChunkBytes, touch }` |
| `has(ns, hashes)` | The subset of `hashes` stored. The chunk store checks it before uploading. |
| `put(ns, sha256, bytes)` | Atomic, and idempotent by hash. Replaces the chunk and sets `lastModified` to now. |
| `get(ns, sha256)` | The bytes, or null only when the chunk is absent. |
| `touch?(ns, hashes)` | Refreshes `lastModified`, and returns the hashes it did not find. |
| `list(ns)` | Every chunk, with its `lastModified`. |
| `delete(ns, sha256)` | Idempotent. |

`touch`, `list` and `lastModified` are the primitives chunk garbage collection
uses, with the commit store's chunk index (see "v3 chunk garbage
collection").

**What the earlier seven-method draft had, and why it was dropped.**

- **Range reads.** A slice of a chunk cannot be checked against the chunk's
  SHA-256, so a ranged read would hand on unverified bytes. Core reads whole
  chunks, and chunking itself gives random access: a reader fetches only the
  parts that cover the range it wants.
- **Streaming bodies.** A chunk is at most 16 MiB, and core must hash a whole
  chunk before it knows the chunk's key. Bodies are `Uint8Array`.
- **`listOlderThan`.** No backend filters a listing by date on the server, so
  `list` returns `lastModified` and core filters.

**Capabilities and their fallbacks.**

- **`maxChunkBytes`**: core cuts chunks of `min(16 MiB, maxChunkBytes)`. The
  same content can therefore be cut differently on two backends. Every
  reference stays readable on both, because its parts are listed; only dedup
  across backends is lost.
- **`touch`**: without it, core puts a chunk it found present again, which
  refreshes `lastModified` just as `touch` would. The same happens with any
  hash `touch` reports missing, which covers a chunk deleted between `has` and
  `touch`. A chunk a commit is about to name is therefore always present and
  fresh.

**Key layout.** Chunks sit under the datastore root, beside `_control/` and
`_litestream/`. They are namespaced, because dedup is per namespace:

```
<prefix>/_blobs/<namespace>/sha256/<first two hex>/<sha256>
```

**Content spanning several chunks.** `BlobRef.sha256` is always the SHA-256 of
the whole content, so `PutOp.sha256` and a put's `expect` keep meaning "the
record's bytes". Content stored as one chunk has no `parts`, and that chunk's
key is `sha256`. Empty content is one empty chunk. Content stored as several
chunks lists them in order, as `parts: [{ sha256, size }]`. JSON without parts
is unchanged.

A manifest chunk was the alternative, and it was rejected. With the parts
listed in the reference, a later GC finds every chunk still in use from the
commits alone, with no extra fetch. With 16 MiB parts, the list costs about
6 KB per GiB of content.

**What core verifies.** On read, the chunk store checks each chunk's length,
then its SHA-256, before handing on any of its bytes. The length is checked
against the size the reference records, not against this backend's
`maxChunkBytes`, because a reference cut on another backend may hold larger
parts. For content in several chunks, it also checks the
SHA-256 of the whole content when the read ends. A mismatch errors the stream
with `ChunkIntegrityError`, and a missing chunk errors it with
`ChunkMissingError`. A `ChunkIntegrityError` names the failing chunk
(`namespace`, `sha256`) when a chunk's length or SHA-256 is wrong; it names
none when every chunk matched and only the whole content's digest did not.
A consumer keeps what a read yields only once the read ends cleanly.

**Optional capabilities beyond `storage/1`** (swamp-club#3617), each an
interface with a type guard in `datastore_storage.ts` beside `TempFileSweeper`.
A storage whose puts are atomic at the object level (a bucket) cannot tear a
chunk and offers none of them; `FileSystemStorage` offers all four.

| Capability | Method | Used for |
|---|---|---|
| `ChunkStatReader` | `statChunks(ns, hashes)` | Sizes and mtimes without reading bytes, so a torn chunk counts as missing |
| `ChunkStaging` | `stageChunks(ns)` | A `ChunkStage` for one commit group: `put(sha256, bytes)` writes a temp file beside the chunk, unsynced and unseen by readers (a hash staged already is skipped); `commit()` syncs every staged file, then renames each into place; `discard()` removes what was not committed |
| `ChunkDirectorySync` | `syncChunkDirectories(ns, hashes)` | The chunk directory barrier; may skip chunks the storage knows durable |
| `ChunkQuarantine` | `quarantineChunk(ns, sha256)` | Moving a chunk aside before deciding to delete it (`read`, `remove`, `putBack` on the handle) |

With `statChunks`, `ChunkStore.missing`, `refresh` and the store-before-write
check are size-aware: a chunk at the wrong size is missing, so a write puts it
again. `ChunkStore` also has `stat`, `syncStored` (the directory barrier
alone, a no-op without the capability), `beginBatch` (a `ChunkBatch`, below),
and, for the read model's checkout-copy guard,
`refOf` (cuts content exactly as `write` does, storing nothing), `putParts`
(puts listed parts straight from a byte-range source with no dedupe, skipping
a part whose bytes no longer match its name; a refused put throws
`ChunkPutError`) and `verifyParts` (reads and hashes stored parts).

**One barrier per commit group** (swamp-club#3617). `ChunkStore.write` takes
an optional `ChunkBatch`. With one, a new chunk goes into the batch: on a
storage with `ChunkStaging` it is staged and stored only when the batch
commits, so no reference to it may be committed before then; elsewhere it is
put at once. A chunk found present (at its size, and touched) is not put; the
batch covers it, and `include` adds the chunks of content stored earlier (a
retry's reused op). `ChunkBatch.commit` is the chunk barrier: the stage's
commit (every new chunk's file synced, then renamed), then one
`syncChunkDirectories` over every chunk the batch covers, new or found
present. A failed commit stores nothing more, and nothing the batch covers
may be committed. `discard` removes whatever was staged and not committed,
and is called whatever happened.

**Damage of the right size is not repaired by writes.** A write trusts its
presence check: a chunk present at its size is refreshed, not uploaded again,
so one damaged in place with the right length stays damaged, and every read of
it fails. A `put` always replaces the chunk, so deleting it, or putting it
again, repairs it. The read model's guard puts such chunks again from a
checkout file in replays, and serve's chunk GC verify pass finds them
("v3 chunk garbage collection").

**For extension authors.** `FileSystemStorage`
(`src/infrastructure/persistence/fs_datastore_storage.ts`) is the reference
implementation. `stageChunks` gives a stage whose `put` creates a temp file
(`createNew`) beside the chunk, writes it whole and closes it unsynced; its
`commit` reopens and syncs every staged file, 64 at a time, then renames each
into place, so a chunk's name never points at bytes a power loss could tear.
Syncing closed files before any rename lets the syncs coalesce: on macOS each
is an `F_FULLFSYNC`, a drive-cache flush, unless the ordering barrier applies
(below). A failed commit removes every
staged file it did not rename; chunks renamed before the failure stay,
harmless because no commit names them yet. `put` is a stage of one, so a
lone put still syncs its file before its rename. When a put fails and the
chunk in place already holds exactly its bytes (a concurrent put of the same
hash won the rename, which Windows refuses to share), the chunk is only
refreshed; otherwise the put throws, never leaving a damaged chunk in place.

`syncChunkDirectories` syncs the shard directory of each chunk not known
durable, 64 at a time, and `sha256/`, the namespace directory, `_blobs/` and
the datastore root once per process, whoever created them, with concurrent
callers sharing one sync. A put that creates a shard or namespace tree drops
the ancestors it created from that memo, so the next barrier syncs them
again. A process-wide memo (`DURABLE_CHUNKS`, by chunk path, at most 100,000
entries before it starts over) records the chunks whose names this process
made durable, so a dedupe hit on one costs no directory sync. A sync marks
its chunks with a token of its own and, when it ends, marks durable only
those still holding that token: a put (each rename), a quarantine, a
`putBack` or a delete by this process drops a chunk from the memo, so a sync
that such a change overtakes marks nothing for it, and a sync that fails
marks nothing. A chunk another process stored, found by a dedupe hit, is
synced the first time this process names it, once per process. Two narrow
gaps are accepted: a dedupe hit on a chunk an older swamp wrote, unsynced,
earlier in this boot is trusted at its size though its bytes may not be on
disk yet; and when another process creates a shard after this process
synced `sha256/`, then crashes before its own barrier, a put here that
dedupes into that shard does not resync `sha256/`. A directory fsync that
fails (`syncDirectory`), EIO included, is swallowed as SQLite does, so a
barrier cannot report a lost directory entry. `quarantineChunk` renames
a chunk to a `.<uuid>.tmp` name in its shard and sets its mtime to now, so
`list` skips it and `removeStaleTempFiles` removes it after the grace period.

**The macOS ordering barrier** (swamp-club#3737). The chunk barrier needs
ordering, not a drive-cache flush: a chunk on the disk no later than the
commit naming it. `commits.db` itself only gets a plain `fsync` (below), so
`F_FULLFSYNC` made the chunk more durable than its commit. On macOS a storage
given `orderedBefore` (the `commits.db` its chunks are named by) syncs chunk
temp files, shard directories and their ancestors with `F_BARRIERFSYNC`
instead, when `_blobs/` and that `commits.db` are on the same device: writes
before the barrier reach the disk before any written to that device after
it. Deno does not expose it, so `barrierSync`
(`src/infrastructure/persistence/barrier_sync.ts`) opens the path read-only
through libc over FFI (`libSystem.B.dylib`, loaded once per process; the
compiled binary has `--allow-ffi`) and calls `fcntl` off the event loop, so
the 64 parallel syncs still overlap. Any failure (libc that will not load, a
path that will not open, a volume that refuses the call, such as a network
filesystem) falls back to the full sync for that call and records the device
for the process (`FULL_SYNC_DEVICES`), so its later syncs go straight to the
full sync; nothing falls back to no sync. A nonblocking FFI call cannot read
`errno`, so an I/O error takes the fallback too, which reports it.
`openV3Datastore` passes `orderedBefore` only for an unreplicated filesystem
datastore (`v3ChunksOrderedBefore`): while replicating, Litestream ships the
commit to the replica before a barriered chunk need be on the disk, so a power
loss could leave the replica naming a lost chunk, and every sync stays full
whatever device the checkout's copy is on. One narrow gap is accepted: when
replication is first turned on, a commit appended just before, its chunk
ordered but perhaps still in the drive cache, can be seeded into the replica
before the drive flushes it. Linux and Windows sync as before.
It validates the namespace and hash before building any path, and uses mtime
as `lastModified`. `assertStorageConformance` in `@swamp-club/swamp-testing`
checks an implementation. `createInMemoryRemote({ storage: true })` provides a
conforming in-memory one. The S3 and GCS implementations are a later
swamp-extensions change.

**The v2 write-sync policy** (swamp-club#4032). Durable v2 data writes
(swamp-club#4017) use the same barrier where it is safe. A repository's sync
policy is its `AtomicWriteSync` hooks (`ordered_sync.ts`): `fullWriteSync`
(the defaults), or `orderedWriteSync`, which on macOS syncs a file or
directory with `F_BARRIERFSYNC` when it is on the catalog database's device,
and in full otherwise. A path on another device (a directory symlinked onto
another volume) or one whose device cannot be looked up is synced in full. A
volume that refuses the barrier is remembered for the process
(`REFUSED_DEVICES`) and synced in full from then on; nothing falls back to no
sync. Elsewhere `orderedWriteSync` is `fullWriteSync`. `createRepositoryContext`
decides the policy once, from the datastore resolver
(`selectDurableWriteSync`): ordered for the built-in filesystem datastore on
the v2 engine with no namespace whose data directory is the repo's own
`.swamp/data` (as the default datastore, or a filesystem datastore whose
`directories` keep data local), and for a context with no resolver. Only
there do the catalog (`catalogDbPath`) and the `latest` markers share the
content's tree, with nothing replicating it, so a version's files and
directory entries reach the disk no later than the marker and the catalog row
written after them. Everything else syncs in full: a custom-path or
namespaced filesystem datastore (its catalog stays in `.swamp/data`, possibly
on another drive), an extension datastore's cache (a push could ship a
version before the barrier puts it on disk, as `v3ChunksOrderedBefore`
guards), v3 (its filter-local versions, swamp-club#4019), and a context given
its own catalog store. The repository exposes its policy as `writeSync`.
`allocateVersion` hands a streaming writer the policy's file sync
(`syncContent`), so `DataWriter.writeStream` syncs its handle the same way.
`WorkflowExecutionService` takes the context's `writeSync` and passes it to
every repository it builds (its own, its step executor's and a nested
workflow's service); `serve_deps_rules_test.ts` checks each construction site
passes it. The per-model lock's directory creation, the refused-push restore
and the libswamp direct construction sites (`data delete`, `rename`, `prune`,
`gc`, `model delete`) keep the full sync. On macOS a durable write to the
default datastore is therefore ordered, not flushed: a power cut can lose the
newest versions, but never publishes one whose content is missing.

### v3 commit store (datastore rework Phase 3)

swamp-club#3236 adds `commits.db`, the store that keeps every partition's
commits and enforces the partition rules in storage. It is dormant: nothing in
production opens it, and `integration/datastore_v3_rules_test.ts` keeps every
importer of `src/domain/datastore_v3/` and `src/infrastructure/datastore_v3/`
inside those two directories.

**Port and adapter.**

- `CommitStore` (`src/domain/datastore_v3/commit_store.ts`) is the repository
  port for partitions:
  - `append(commit)` returns `appended` with the commit's seq, or
    `duplicate` with the seq an earlier commit with that txnId landed at.
  - `readPartition(namespace, partition, fromSeq, limit)` reads commits in
    seq order.
  - `head(namespace, partition)` returns the seq and highest fence.
  - `changesSince(cursor, limit)` reads the store-wide change feed.
  - `compactionStatus`, `compactHistory` and `readCompactedBase` compact
    history and read the compacted base (swamp-club#3258, "v3 history
    compaction" below). `changesSince` and `readPartition` reject with
    `CommitsCompactedError` below the compaction point.
  - `close()` lets queued appends finish, then every other call rejects.
- `SqliteCommitStore` (`src/infrastructure/datastore_v3/sqlite_commit_store.ts`)
  implements it over `node:sqlite`, the binding `_catalog.db` uses.
- It is core's own store, not an extension contract. `commits/1`, for
  backends that are themselves the commit store, is a Phase 8 item.

**The rules stay in the aggregate.** An append never re-implements a rule. It
rebuilds the `Partition` and calls `Partition.append` inside the transaction,
so a refusal is the domain's `CommitRejectedError` and writes nothing. The
unique keys below back the seq and txnId rules up in SQL. A damaged store
raises `CommitStoreCorruptError`, naming the namespace, partition and seq, so
it is never reported as a refusal of the new commit. A store is damaged when a
stored commit does not parse, does not match its row's seq, namespace,
partition or txnId, or breaks a rule against the commits before it; when a
snapshot is invalid; when a head row disagrees with its commits; or when a
txnId the partition has applied has no stored commit.
Stored rows are read through `Commit.fromJSON`, so they pass the same checks
as a commit a client sends.

**Schema.** Version 1, in `PRAGMA user_version`. Migrations are an ordered
list in the store: migration `i` takes version `i` to `i + 1`, a new one is
appended, and a shipped one is never edited. A database at a newer version is
refused (`upgrade swamp`) rather than read with the wrong expectations.

| Table | Key | Holds |
|---|---|---|
| `commits` | `cursor` (`AUTOINCREMENT`); unique `(namespace, partition, seq)` and `(namespace, partition, txn_id)` | The commit's JSON (`Commit.toJSON`, inline digests left out) and the lookup columns `txn_id`, `fence` and `at` |
| `partition_heads` | `(namespace, partition)` | The seq and highest fence, so an append never scans |
| `partition_snapshots` | `(namespace, partition)` | The partition's latest snapshot and its seq |

**One transaction per commit.** An append runs synchronously from
`BEGIN IMMEDIATE` to `COMMIT`. It takes the write lock up front, because a
deferred `BEGIN` in WAL mode can fail on a stale snapshot even with
`busy_timeout`, as `_catalog.db` did (swamp-club#2671). Inside it the store:

1. reads the head row and compares its seq with the rebuilt partition's;
2. applies the commit with `Partition.append`;
3. writes the commit row, the head row (its fence read from the partition)
   and, on every 1,000th commit, a snapshot.

A refusal rolls back and leaves the rebuilt partition unchanged. Any other
failure rolls back and drops the rebuilt partition, which may be ahead of the
file. Because the append is synchronous, it blocks the event loop for its
`fsync`.

**Group commit (swamp-club#3915).** Once serve writes for a team, many
appends arrive together, so the store bounds the blocking per burst rather
than per commit. Appends queued while a transaction runs share the next
`BEGIN IMMEDIATE … COMMIT`, up to `GROUP_COMMIT_MAX_COMMITS` (64), and the
group stops taking commits once rebuilding its partitions has taken
`GROUP_COMMIT_MAX_WAIT_MS` (50 ms). Each commit runs in its own savepoint:

- a refusal rolls back that commit alone, and a duplicate writes nothing;
- a stale head, or any failure other than a refusal, ends the group at that
  commit. The stale commit is retried alone through the head check below,
  and the commits after it go to the next transaction, so order and cursors
  are exactly those of one append at a time.

Any other queued operation (a fence raise, compaction, truncation, a
high-water read) closes the open group, so nothing is reordered around it. A
group of one is today's path. The outbox's `prepare` (also
`synchronous=FULL`) is grouped the same way: the prepares made in one
microtask are written in one transaction, a savepoint each. A burst of N
forwarded commits therefore pays two fsyncs, not 2N.
`src/infrastructure/datastore_v3/sqlite_commit_store_group_commit_property_test.ts`
appends random bursts (valid, duplicate, seq-gap, stale-fence, unfenced,
expect-failed and failing-after-writing commits) concurrently to a grouped
store and one at a time to an ungrouped one, and requires identical outcomes
and identical rows. Measured on an Apple M5 Max
(`scripts/bench_v3_serve_datastore_api.ts`, A/A spread 1.06×): a burst of 32
appends takes 1.4 ms grouped and 3.5 ms ungrouped; a solo append is unchanged
at about 0.09 ms. macOS `fsync` is cheap, so the gap is wider on Linux.

**Rebuilding a partition.** Each store queues its appends one at a time. The
queue rebuilds a partition, which is asynchronous because `Commit.fromJSON`
recomputes inline digests, before the transaction starts. It never rebuilds
inside one.

- **From a snapshot.** `Partition.snapshot()` gives the partition's state
  as plain data: seq, fence, lease holder, record digests, and each data
  name's live versions and high-water mark. `Partition.restore()` refuses a
  value that breaks the partition's invariants. The store writes a snapshot
  every 1,000 commits of a partition, in the append's transaction, and
  rebuilds from the latest one plus the commits after it.
- **No txnIds in the snapshot.** They grow with every commit the partition
  ever had, so a snapshot holding them would rewrite more of the WAL that
  Litestream replicates every 1,000 commits. The rest of a snapshot grows only
  with the partition's live state. Instead, `restore` takes a synchronous,
  exact lookup for txnIds at or before the snapshot's seq, and
  `Partition.append` uses it in its duplicate check, so the rule stays in the
  aggregate. The store answers the lookup from the unique `txn_id` index,
  bounded by the snapshot's seq so that the commits it replays after the
  snapshot are not taken for retries of themselves. A lookup that missed a
  txnId would let a retry apply twice.
- **Measured** on an Apple M5 Max with a model partition of 10,999 commits
  (`scripts/bench_commit_store.ts`). Each commit is an inline put and a
  data-version, plus a delete every tenth:

  | | Time |
  |---|---|
  | Replay from seq 1 | 268 ms |
  | Snapshot plus the 999 commits after it | 35 ms |
  | Writing a snapshot (once per 1,000 appends) | 2 ms |
  | Appending to a cached partition | 0.07 ms |

  About 80% of a full replay is `Commit.fromJSON` recomputing inline digests.
  Replay grows with the partition, and a short-lived CLI command pays it on
  its first append to that partition, so the store snapshots.

  Real commits cost far more to replay than the bench's. On a team member
  (GCE e2-standard-2), rebuilding a 1,352-commit partition whose 352 commits
  past its snapshot carry 6 MB of inline content took about 1.0 s, and every
  command paid it for each partition serve's commits touched
  (swamp-club#4631). A follower store therefore appends without a rebuild
  where it can; see "Follower mode".
- **Cache.** Each store keeps rebuilt partitions in an LRU of 1,024 entries.
  Serve is long-lived and every workflow run is a new partition, so the
  number of cached partitions is bounded. When an append writes a snapshot,
  the cached partition is replaced by one restored from it, so it holds at
  most the snapshot interval of txnIds; older ones resolve through the
  bounded lookup above (swamp-club#3915). A busy partition no longer grows
  while it stays cached: after 5,000 appends with an interval of 1,000 it
  holds at most 1,000 txnIds, where it held 5,000.
- **Head check.** A cached partition whose seq differs from the head row was
  overtaken by another connection. The store drops it, rebuilds and retries
  once. A second writer is a bug the writer lease prevents, but the
  store stays correct. If the partition is stale again straight after the
  rebuild, the store compares the head row with the last stored commit while
  it holds the write lock. A mismatch means damage, and the store raises
  `CommitStoreCorruptError`.

**Change cursor.** `commits.cursor` is an `AUTOINCREMENT` key, so a value is
never reused even after a later prune deletes rows. `changesSince(cursor)`
returns rows above it in cursor order. Rows appear in cursor order only
because the writer lease serializes appends, one commit section at a time
(see **One commit section at a time**): no reader can see cursor `n + 1`
committed before `n`. The read model and the Phase 5 commit feed rely on
that.

**SQLite settings.**

- WAL, `synchronous=FULL` (a commit is durable when append returns), a
  5-second `busy_timeout`, and no foreign keys (the schema has none).
- Never a forced checkpoint: Litestream replicates the WAL, and
  `catalog_store.ts`'s `wal_checkpoint(TRUNCATE)` made the replica 11 times
  larger (`datastore-litestream.md`). A copy a sidecar replicates turns
  auto-checkpoint off before the sidecar starts, so only Litestream
  checkpoints it (swamp-club#3935, "Verifying the replica" in
  `datastore-litestream.md`); any other `commits.db` keeps SQLite's default,
  a serve follower's copy included until its own sidecar starts
  (swamp-club#4679). A fitness rule refuses `wal_checkpoint` and
  `wal_autocheckpoint` in v3 code but for those two pinned sites.
- Solo mode keeps one idle Litestream sidecar across write commands. A
  sidecar per command never compacts, so a day's replica of 252 objects took
  18–121 s to restore against 1.1–5.7 s compacted. A writer closes
  `commits.db` while its sidecar still holds it (sync, close, then stop), or
  the next sidecar uploads a full snapshot (Phase 4A in
  `datastore-litestream.md`).
- One connection per store, and one writing process per file.

**One `commits.db` per datastore.** Namespaces share one database, keyed by a
`namespace` column, rather than one database each.

- The Litestream record puts the replica beside `_control/` at
  `_litestream/<fence>/`, and the writer lease under `_control/writer/`
  carries one fence per datastore. One database matches one fence and one
  sidecar. In solo mode the path's fence is the one at which the checkout's
  replication lineage began (Phase 4A in `datastore-litestream.md`).
- Serve handles several namespaces with one connection and one sidecar, not
  one of each per namespace.
- Failover restores one database.
- One database per datastore, but one copy per machine while replicating
  (swamp-club#3482, Phase 4D2): each checkout keeps its own `commits.db`
  under `.swamp/_datastore_v3_copies/<datastore hash>/`, restored from the
  replica and replicated by its writer. Chunks, the format marker and the
  lease stay in the datastore. `v3CommitsDbPath` is the only place that
  decides which file a checkout opens (a fitness rule pins it), and without
  replication it is the datastore's own, as before.
- The cost: restoring one namespace restores them all, and a busy namespace
  grows the shared file. Namespaces that share a datastore already share its
  bucket and its writer, so that is accepted.
- An unnamespaced datastore's commits have namespace `""`. Its chunks live
  under `_blobs/_default/` (swamp-club#3237, "v3 chunk storage" above).

**Large changes.** A commit carries at most `MAX_COMMIT_OPS` (10,000) ops.
The commit-log unit splits a partition's larger change sets across several
commits, between batches (swamp-club#3250, "v3 commit-log unit of work"
below).

### v3 commit-log unit of work (datastore rework Phase 3)

swamp-club#3240 implements decisions 1 to 7 of "v3 domain model" above. The
commit-log unit is dormant: `integration/datastore_v3_rules_test.ts` (rule 5)
keeps every production file outside the v3 directories from importing it, and
only tests open it until the v3 opt-in. The binding registry is the one change
it shares with v2.

**The binding registry.** `unitOfWorkBinding`
(`src/infrastructure/persistence/unit_of_work_binding.ts`) implements the
`UnitOfWorkBinding` port (`src/domain/datastore/unit_of_work.ts`). The port
lives in the generic datastore context, because persistence may not import the
dormant v3 context. It holds two weak maps:

- `bind(uow, hook)` / `boundHook(uow)`: which repository context a unit
  serves. The legacy adapter binds every unit it builds over a hook, and the
  commit-log adapter binds its own. Identity decides, so a wrapper of a hook
  never matches. `legacyUnitOfWorkTarget` stays as the legacy-only view.
- `requireUnit(hook)` / `requiresUnit(hook)`: a context that has no route 2.
  `runInCommitLogRoot` marks its context's hook, and `createRepositoryContext`
  marks a v3 context's when it builds it (swamp-club#3279), so a write before
  any root opens is refused too. A mark is permanent for the process, so a hook
  instance must never be shared between a v2 and a v3 context. A legacy unit
  forwards each change to the hook, which would be route 2 by another name:
  the legacy adapter refuses to build one over a marked hook, and
  `signalChange` refuses to stage a marked hook's write into one built
  before the mark.

`signalChange` routes a hooked write in this order: into the ambient unit when
it is bound to the write's hook; otherwise, when the hook requires a unit,
refuse with `UnscopedWriteRefusedError` before anything is marked or written
(decision 3); otherwise route 2, exactly as before. That covers the CLI's
managed-lockfile root (swamp-club#3192): a v3 repository write inside it meets
a root bound to the transaction's own hook, and is refused.
`integration/datastore_write_seams_rules_test.ts` pins every `bind`,
`boundHook`, `requireUnit` and `legacyUnitOfWorkTarget` caller.

**Typed changes and content.** A `TypedChange` is either an op built by the
op factories, or a pending put: intent, key, optional `expect` and a
`ContentSource`. A put whose content needs a chunk cannot be built before the
chunk is stored (`putOp` takes its `BlobRef`), so the unit stores content when
it commits, and an abandoned unit stores nothing. A `ContentSource` is bytes,
or a function returning a fresh stream each time it is called (a repository
passes "open the file I just wrote"), so large content is never held in
memory between staging and commit. The unit reads a stream a piece at a
time until it ends or holds more than `MAX_INLINE_BYTES`: content that ends
within the limit is inlined, anything longer goes, with what was already
read, through `ChunkStore.write`. Bytes are copied when staged. A retry calls the source
again. A source is read at commit and at most once: a retry reuses the
content stored the first time. Before reading it, the unit drops a stream put
that a later put or tombstone of the same key with no `expect` supersedes,
among the unflushed batches and the pending groups not being appended whose
put is not stored yet (swamp-club#3250); a group emptied so is dropped, since a
commit carries an op. A stream put superseded while its group is being
appended cannot leave that group; the append skips it, also when its stream
fails because the file is gone, and commits nothing when no op is left. So a
repository may rewrite or remove a file it staged
as a stream, provided it stages the change that does so; until then the file
must stay readable and unchanged. Another unit's removal is not seen by these
checks. A stream put of a data version's `raw` whose file is gone is dropped
with the rest of that version (its `metadata.yaml` put, `data-version` op and a
`latest` put naming it) when the commit log shows another writer's tombstone as
the key's last change since the unit opened; any other missing file still fails
the commit (swamp-club#5874). A commit the partition refuses with
`version-reused` names the refused version's `metadata.yaml` key. The unit then
checks every version the commit records in one pass, after a serve-mode
checkout catches the partition up, and leaves out the same way each one whose
`raw` and `metadata.yaml` were tombstoned since the unit opened and never put
(below the partition's compaction point the compacted base answers: a version
live there was recorded) and whose `raw` this checkout no longer holds. The
rest of the commit is appended again at the new head, so a version another
writer removed before the unit recorded it is never recorded and the unit's
other work still lands (swamp-club#5940). Otherwise the refusal stands: a
recorded version whose number the unit reused off a stale copy, a number
another checkout or a rollback retired for its own version while this
checkout's files remain, a refusal with no key or naming a version the commit
does not hold, and any commit with a `data.rename` intent, whose versions land
together or not at all. The run's record still names a version left out, as it
names a version retention removes later; the warning is a log line, which JSON
output never carries.
`stage(StagedChange)`, the
path-only form, is refused with `PathOnlyChangeRefusedError`: there is no
path-to-op guessing. Changes are checked where they are staged (the
partition matches the intent, a pending put's key and `expect` build a valid
put, at most `MAX_COMMIT_OPS` per partition in one `stageOps` batch, no
`lease` ops, which only the lease machinery writes), so a bad change fails at the call that
made it rather than blocking the partitions after it at commit.

**Commit order and failure.** `commit` and `checkpoint` group the changes by
partition, in first-touched order with workflow-run partitions last
(decision 7). For each partition the unit stores its content first, so no
commit names a missing chunk, then builds one `Commit`: `seq` is the
partition's head plus one, read when it appends; `txnId` is fixed when the
group forms; plus the writer, the fence when one is given, and `at`. The head
read and the append run under a per-partition lock keyed by sink, namespace
and partition, so two units in one process never take the same seq; the lock
is released on every outcome and its entry dropped when its queue drains.

A pending put may carry a `withdrawn` predicate (swamp-club#4171). The unit asks
it before storing the put's content, which it then skips, and under that lock,
on each attempt to append including a seq-gap rebuild, where it drops the put's
op when it answers true. The check under the lock is the one that decides. A content read before another owner
wrote the record, and the op a retry reuses, can therefore never land over that
owner's commit: a check that came earlier appends first, and a commit that moved
the head without sharing the lock surfaces as a seq gap, which asks again. A group left with no op commits
nothing and discards any outbox entry an earlier attempt prepared, and the
unit does not count its partition as landed. Its stored chunks wait for chunk
garbage collection, as an abandoned unit's do. Only an executor's run record
sets the predicate.

**The chunk barrier** (swamp-club#3617). `appendGroup` stores the group's
content into one `ChunkBatch` (`ChunkStore.beginBatch`) and commits the batch
before the partition lock: a commit is never prepared or appended while a
power loss could lose the bytes or the rename of a chunk it names. On a
storage that stages chunks, the group's new chunks have their files synced
together, then are renamed, then one directory sync phase covers every chunk
the group names, stored now, found present, or reused by a retry
(`include`). A failed barrier fails the group as a failed store does, and a
retry stores again whatever it did not store. The batch is discarded
whatever happened. Chunks stored again later (the overlap branch's restore
before the append, and the post-landing restore) go through
`restoreMissingChunks`, which runs a batch of its own, committed only when it
stored something. Nothing is synced for a group whose content is all inline,
and only the stage's file syncs (no directory syncs) on a storage without
`ChunkDirectorySync`; a storage with neither capability puts each chunk at
once.

What it costs, vs main (swamp-club#3617). Main synced no chunk, so every
millisecond here is new. In-process bench (`scripts/bench_v3_chunk_barrier.ts`:
the real `FileSystemStorage`, `ChunkStore` and commit-log unit on a temp
directory, 16 KiB blobs of one chunk each, medians of 2 runs of 9 with an A/A
control), main at 270eb2fe6 against the barrier:

| Case | macOS main | macOS barrier | Linux main | Linux barrier |
|---|---|---|---|---|
| 1 new chunk | 0.5 ms | 8.4 ms | 1.1 ms | 2.3 ms |
| 10 new chunks | 2.8 ms | 21.0 ms | 5.3 ms | 7.5 ms |
| 200 new chunks | 52 ms | 181 ms | 79 ms | 104 ms |
| 200 dedupes, chunks another process stored | 18 ms | 28 ms | 30 ms | 34 ms |
| 200 dedupes, chunks this process stored | 18 ms | 22 ms | 30 ms | 32 ms |

swamp-uat#496 vs main, real CLI, 3 samples a run:

| Line | macOS main | macOS barrier | Linux main | Linux barrier |
|---|---|---|---|---|
| v3 write (`model method run`) | 566 ms | 762 ms | 551 ms | 550 ms |
| v3 first clone (1000 items) | 4430 ms | 4463 ms | 5736 ms | 5949 ms |
| v3 delete visibility | 1071 ms | 1197 ms | 1101 ms | 1066 ms |

A command that stores a new non-inline chunk pays one file sync and one
directory sync. On macOS `FsFile.sync()` is `F_FULLFSYNC`, which waits for the
whole drive cache, so its cost depends on what every process wrote just
before: about 10 to 25 ms on an idle Mac, and 200 ms or more when other
processes keep the disk busy (the macOS uat#496 figures above were taken with
other processes writing 1 to 2 GB/s; a direct A/B gave +217 ms). Linux figures
are from a Docker Desktop VM (ext4 volume), whose cheap fsync understates bare
metal; no bare-metal figure was taken.

The ordering barrier (swamp-club#3737) on macOS arm64 (APFS), against the
#3617 barrier on main at 55c5a07e9 and the swamp before it (270eb2fe6). In
process, the same bench, medians of 3 interleaved runs of 9 with an A/A
control, on an idle disk and with `dd` rewriting a 2 GiB file throughout:

| Case | before #3617 | main | ordering barrier |
|---|---|---|---|
| 1 new chunk, idle | 0.5 ms | 8.5 ms | 1.6 ms |
| 10 new chunks, idle | 2.7 ms | 20.5 ms | 5.0 ms |
| 200 new chunks, idle | 51 ms | 135 ms | 66 ms |
| 1 new chunk, under load | 0.5 ms | 34 ms | 3.6 ms |
| 10 new chunks, under load | 3.0 ms | 76 ms | 8.2 ms |
| 200 new chunks, under load | 54 ms | 348 ms | 80 ms |

The uat#496 v3 write line (`model method run` of `shell-echo`) stores no
chunk: its content is all inline, so it never reached the barrier, and it
reads the same on main, the ordering barrier, and a build with every chunk
sync removed (536, 542 and 540 ms, medians of 6 interleaved runs, idle). The
same line with an 18 KiB random output, so each run stores new chunks, on
the compiled binaries, 9 rounds in rotated order: idle, 598 ms on main,
578 ms with the ordering barrier, 574 ms with no chunk sync, the barrier
ahead of main in every round (median gap 12 ms). Under the `dd` load, with
other processes also loading the machine, 1688, 1415 and 1252 ms, the barrier
ahead of main in each of 6 rounds. Linux and Windows take the same path as
before.

- **No atomicity across partitions.** When a partition fails, the partitions
  before it stay committed and the ones after it are not tried. A refusal is
  the exception: the flush goes on past it (below).
- **Pending groups.** A partition whose commit failed stays pending with its
  txnId. The unit's next `checkpoint`, or its `commit`, rebuilds it at the
  current head with the same txnId, so a commit that had landed is reported
  `duplicate` and lands once. `commit` ends the unit whether or not it
  succeeds (the `UnitOfWork` contract), so what is still pending when the
  unit's own commit fails is reported failed and dropped with it, outbox
  entries included (**v3 commit outbox**); a caller that must retry
  checkpoints first. A retry older than `OUTBOX_RETRY_BOUND_MS` is refused
  (`retry-expired`) before it is appended.
- **Refusals.** The refused partition's changes are dropped: they can never
  land as they are, and keeping them would block every partition staged
  after them. The flush goes on to the other partitions, then throws one
  `PartitionsRefusedError` (swamp-club#3257). It is a `CommitRejectedError`
  with the first refusal's reason, its message carries each refusal's, and
  it lists every refusal not yet acknowledged, earlier flushes' included,
  each with the data versions its changes recorded. Every flush throws it
  until the refusals are acknowledged, so none is cleared unseen. When
  another failure stops the flush after a refusal (a transient append
  error, or a second `seq-gap`), the refusal is thrown with that failure as
  its `cause`, and the failed partition stays pending. A `seq-gap` is not a
  refusal: another append moved the head first, so the append is rebuilt at
  the new head once more in the same flush, and if that also meets a gap the
  partition stays pending for the next checkpoint and the flush stops.
- **Splits (swamp-club#3250).** A partition holding more than
  `MAX_COMMIT_OPS` changes in one flush forms several groups, split between
  `stageOps` batches, so one batch always lands in one commit. Each split has
  its own txnId and commits in order. A refused split drops the splits of its
  partition formed in the same flush, which were staged after it; a batch
  staged after that flush forms its own group and commits on its own. Splits
  give up the single commit: when a later split fails, the earlier ones stay
  landed, and between two splits a reader can see part of the operation (a
  name's version tombstones without its latest-marker change). The final
  state is the same. When a later split is refused, the earlier ones keep
  what they recorded: a stream put elided because a tombstone in the refused
  split superseded it leaves its version recorded with `metadata.yaml` and no
  `raw`. That is v2's own failure mode for a crash between its metadata and
  content writes; the next save or delete of the name settles it. The issue asked for the unit to refuse more changes
  until a checkpoint; splitting at group formation keeps child units
  all-or-nothing and needs no caller to checkpoint.
- **Abandon** discards staged and pending changes (decision 4). A
  checkpoint already in progress finishes first, so what it commits stays
  committed. Chunks already stored stay for chunk garbage collection.
- **Run records and refusals (swamp-club#3257).** A run record never names
  data whose partition was refused. The issue offered two ways: hold the run
  record back (or commit it with the step failed), or have the record name
  only versions that landed. This takes the first, with the step failed:
  - Naming only landed versions would make the committed record differ from
    the local file, which every read-model gate compares by bytes; would
    leave the step `succeeded` with its provenance silently gone, though
    later steps may have read that data; and the run cannot know at save
    time what will land, only at commit.
  - A run's record is rewritten whole on each save, so a save after a
    refusal still names what it refused. So the unit holds every run
    partition back for the rest of its life once a non-run partition is
    refused, not for one flush, and keeps it pending rather than dropping
    it, so the run's snapshot is not lost with it.
  - `acknowledgeRefusals()` releases them. A root that ends without it
    throws the refusal again, and its held run records are lost with it, as
    on any failed commit. The local record stays, still naming the refused
    data.
  - `runInCommitLogRoot`'s `onRefused` settles a refusal at the root, where
    a checkpoint is possible (a use case's unit is a child and cannot): a
    root that commits checkpoints first (again, up to three times, after a
    transient failure, so a refusal behind it is still met there) and, on a
    refusal, runs `onRefused` with itself ambient, acknowledges, commits,
    then throws the refusal. A step's failure reason carries the refusals'
    messages, not the held-run list.
    `reconcileRefusedRuns` (`refused_run_records.ts`) is the callback for a
    workflow run: it saves each held run again with
    `WorkflowRun.failStepsNamingRefusedData`, which fails the steps whose
    data artifacts name a refused version (by data id and version, which
    both the refusal and the step record), their jobs, and a succeeded run
    (also when only a workflow-scope report artifact names one). A
    suspended or cancelled run keeps its status. The re-save supersedes the
    held record, so the store, and every later save of the run, records
    those steps failed. The refusals `onRefused` sees are all that
    acknowledging clears. When `onRefused` throws, the refusal is logged
    and the root is discarded.
  - A run's root on a v3 context passes it (swamp-club#3279, "v3 opt-in").
- **Checkpoint** commits what is staged so far and keeps the unit open
  (decision 6).

**The outbox seam.** The unit appends through a `CommitSink`
(`append` and `head`). A v3 datastore's sink also carries the commit outbox
(`outbox`), which makes each commit durable across a crash until it lands;
a bare `CommitStore` carries none and prepares nothing. See **v3 commit
outbox**.

**Roots, children and run outcomes.** `runInCommitLogRoot(repoContext,
options, fn)` mirrors `runInRootUnitOfWork`: it refuses a context without a
hook, marks the hook with `requireUnit`, and runs `fn` with the root ambient.
Opened inside an open commit-log unit for the same hook it is a child: its
`commit` hands its batches, in order and one by one, to the root, its `abandon`
discards them (and refuses changes staged after it), and `checkpoint` on it throws. A root's checkpoint commits what has
been handed to it so far. The root ends as its `disposition` option decides,
the way `pushWhen` decides a legacy root's push: by default it commits when
`fn` resolves and discards when it throws. `runOutcomeDisposition` is
decision 5 for a workflow run: commit when the run ends `completed`,
`failed`, `suspended` or `cancelled`, discard on a throw. A failed or
cancelled run must resolve with its status, not throw, or its record is
discarded, back to what its last checkpoint committed (decision 6).
`withUnitOfWork` (`src/libswamp/unit_of_work.ts`) ends a v3
unit, which `takesTypedChanges` tells apart, as decision 5 says
(swamp-club#3257): it commits once the stream yields `completed`,
`suspended`, `cancelled` or, since swamp-club#3279, a reported `error`,
including when the consumer then stops with `return()`, and abandons on a
throw or a stop before any of them. A legacy unit ends as before. The v3
opt-in opens roots that follow their v2 push policy instead of
`runOutcomeDisposition` ("v3 opt-in"). `result()` stops at
`completed`, before the executor's last save of the run, so a run read
that way commits the record as the run last saved it, still `running`, as
v2 leaves the local file; the CLI and serve drain the stream.

**The v2 gate.** `integration/usecase_sync_characterization_routing_test.ts`
recorded today's routing before the registry landed (a root, a use-case
child, a nested root over another hook, a wrapped hook, a unit no adapter
bound, and the lockfile root), and every existing characterization and
root-unit suite passed unchanged after it. A temporary route recorder over
the whole test suite gave the same set of route-1 and route-2 writes before
and after.

### v3 repository staging (datastore rework Phase 3)

swamp-club#3250 makes the data and output repositories stage typed changes
when they run on v3, for every write they make. It is the first of three
repository staging groups; definition, workflow and evaluated staging, and
run and vault config staging, add builders to the same route. It is dormant:
nothing reaches it until a hook requires a unit, which only a commit-log root
marks. Nothing changes on v2: the builders never run there.

**The shared route: two calls.** The issue sketched one pre-write call with a
lazy builder, `signalChange(markDirty, pathChange, () => typedChanges)`. The
typed changes cannot be built before the write: the version is allocated by
it, the content and metadata are written by it, and whether the latest marker
moved is decided by it. Moving the call after the write would change v2's
pre-write signal timing. So a repository makes two calls
(`src/infrastructure/persistence/unit_of_work_scope.ts`):

1. **Before the write**, `signalChange(markDirty, pathChange, { typed: true })`
   as today. On v2 the option changes nothing. In a unit bound to the hook
   that takes typed changes, the path change is checked (a write outside a
   bound unit is still refused before anything is written) but not staged,
   since a commit-log unit refuses path-only changes. A repository that has no
   builders yet leaves the option out, so its path change still reaches the
   unit and is refused there (`PathOnlyChangeRefusedError`).
2. **After the write**, `stageTyped(markDirty, build)`, once per batch. It
   returns at once when there is no hook or the hook does not require a unit
   (every v2 context), so `build` never runs and nothing is read. In a bound
   unit that takes typed changes it runs `build` and stages the result as one
   `stageOps` batch. On a v3 hook with no such unit ambient it throws
   `UnscopedWriteRefusedError` rather than drop the change.

Which units take typed changes is a persistence-only registry beside the
binding (`typedStagers` in `unit_of_work_binding.ts`): the commit-log adapter
registers each unit it builds. It lives there, not in the domain port, so the
`datastore` context never depends on `datastore_v3`, and persistence never
imports the commit-log unit. `integration/datastore_write_seams_rules_test.ts`
pins the registry's callers, and rule 7 accepts `stageTyped(this.markDirty,
…)` beside `signalChange`. `integration/datastore_v3_rules_test.ts` pins the
new imports of `src/domain/datastore_v3/` from persistence: type-only ones in
the route, and the repositories' builders.

**The change factory.** `ModelChanges` (`src/domain/datastore_v3/
repository_changes.ts`) builds every typed change from what a repository
already has: behavior type and id, data name, version, output file. It derives
the partition with `partitionOf` and builds intents with `createIntent` and
`modelRef`; record keys come from segments in today's layout, never from an
OS path. After a write, the repository reads back what it wrote (on v3 only,
inside `build`): the metadata bytes and parsed metadata, the content as bytes
up to `MAX_INLINE_BYTES` and as a stream that opens the file at commit above
it, and the latest marker's bytes.

**Batches.** Each version is its own batch (its puts and `data-version`, or its
two tombstones), and each latest-marker change is its own, so no write path
builds a batch over `MAX_COMMIT_OPS` and a large removal splits between
versions ("Splits" above). A rename is one batch, so it lands in one commit.

**The mapping.** Every write of the data repository
(`unified_data_repository.ts`), and what it stages after it:

| Write | Typed changes |
|---|---|
| `save`, `finalizeVersion` | `data.save`: puts of `raw` and `metadata.yaml`, the `data-version` op, and a put of the latest marker when the marker now names the version. Staged before the write-time prune, so a failed prune never leaves the version local-only |
| write-time prune (`pruneExcessVersions`) | Per pruned version, `data.gc` tombstones of `raw` and `metadata.yaml` with the version |
| `append` | `data.append`: puts of `raw` and `metadata.yaml` (expecting the digest of the metadata it rewrote) and a `data-version` op re-recording the live version it extended |
| `delete(version)` | `data.delete` tombstones of the version's two files, then the marker as the delete left it: a put of the lowered latest or of `NO_PROMOTED_VERSION`, or a version-less `data.delete` tombstone when the name directory went |
| `delete(name)`, `data prune` | Per version listed before the removal, `data.delete` tombstones with its version; then a version-less `data.delete` tombstone of the marker |
| `removeLatestMarker` (expiry) | A version-less `data.gc` tombstone of the marker: the read model drops the name's rows and keeps its versions |
| `rename` | One batch with `data.rename` intents (naming both names): the new name's version files and `data-version`, its marker when it moved, the old name's marker version (`renamedTo`) and its marker. The inner save stages nothing of its own; its prune stages as above. A rollback stages the new name's marker as it left it |
| `collectGarbage` | Per removed version, `data.gc` tombstones with the version, staged after the parallel removals; then the marker as GC left it |
| `saveDeferred`, deferred `allocateVersion`, `finalizeVersionDeferred` | Nothing: a deferred version reaches v3 when it is promoted |
| `advanceLatestMarkers` | Per promoted version, as `save`; a version whose metadata is gone stages its `raw` and marker but no `data-version`, as its catalog row is dropped |
| `rollbackVersions` | For a version that was staged: versioned `data.delete` tombstones and the marker as the rollback left it. A version counts as staged when it has a settled catalog row (finalized or promoted) or the name's marker names it (promoted without metadata). A version still pending, allocated but never finalized (a failed stream write), or whose pending row failed to write was never staged and never moved the marker, so it stages nothing: a tombstone would retire a number another process may since have been given, or remove that process's recorded version, and a marker would overwrite its marker (swamp-club#6027). When the catalog cannot be read, it stages as before. A version promoted without metadata and then passed by a newer promotion has neither a settled row nor the marker, so its rollback stages nothing and leaves its `raw` record |
| orphan reclaim | A version a dead process had promoted (its marker names it) stages as a promotion; a removed orphan was never promoted, so it stages nothing, nor does a name only such orphans emptied (swamp-club#6027) |

The output repository (`yaml_output_repository.ts`) stages an `output.save`
put of a record's YAML after `save`, and an `output.delete` tombstone after
removing one (`delete`, `deleteOlderThan`, `deleteByMethodLifetime`). A record
that never parsed has no output id, so no repository ever put it, and its
removal stages nothing. Run logs have no typed change: they are local-only
(swamp-club#3257, below), and their removals inside a datastore declare
`typed` so they are not refused.

**The `bulk` mapping.** Neither repository stages a `bulk` change on v2. Their
directory marks (a data name's or a version's directory) become per-key
changes: a version directory holds exactly `raw` and `metadata.yaml`, and a
name directory those of each version plus `latest`. There are no prefix
tombstones.

**Staging errors are never only logged.** Staging runs outside the catch blocks
that log and continue (`advanceLatestMarkers`, `rollbackVersions`, GC's
`allSettled` batches), so a v3 refusal surfaces. `advanceLatestMarkers` and
`rollbackVersions` collect them and throw after every receipt (one error, or
an `AggregateError`), so one refusal stops no other promotion. Two places log
one instead, because an earlier error is already on its way to the caller: a
rollback inside a failed `saveDeferred` or deferred `allocateVersion`, and
the rollback of a failed rename. That error fails the operation either way.
The first applies on v3 only: on v2 a failed write's rollback runs exactly as
before, and its own error still reaches the caller.

An append's metadata `expect` needs the digest of the file it rewrites, read
before the write. `typedStagingActive(markDirty)` says whether `stageTyped`
would run its builder now, so only v3 reads it; rule 7 accepts it beside the
other two calls.

**Chunk GC's post-commit check (swamp-club#3249).** Every commit a unit lands
runs `restoreMissingChunks` for each blob put it names, a retry that reused
a stored op included, so no landed commit names a chunk a racing sweep
deleted. The check reads a put's source again only when one of its chunks is
missing: the one exception to "read at most once", for repair after a GC
race. A file-backed source reopens the file the repository wrote; when the
file has changed since, the content no longer gives the same `BlobRef` and
the commit fails loudly rather than store other bytes. A superseded put that
the unit dropped never commits, so it needs no check.

**The gate.** `integration/datastore_v3_repository_staging_test.ts` runs the
real repositories on v3 in a commit-log root over `SqliteCommitStore` and
filesystem `storage/1`, solo and namespaced, and catches up a read model into
a second directory. Its files and `_catalog_v3.db` must equal what the
repositories wrote, for every path above. That includes version reuse,
out-of-order writers, a late version below a rename marker, an append after a
top delete, a save pruned in the same unit, and a use case's child unit. GC
and `delete(name)` above `MAX_COMMIT_OPS` split into two commits, in a root
and in a child.

#### Definition, workflow and evaluated repositories (swamp-club#3256)

The second staging group: `yaml_definition_repository.ts`,
`yaml_workflow_repository.ts`, `yaml_evaluated_definition_repository.ts` and
`yaml_evaluated_workflow_repository.ts` stage typed changes for every write
they make on v3, through the same two calls. v2 does not change: every read
a typed change needs and every builder runs only behind `typedStagingActive`
or inside `stageTyped`.

**Which writes are datastore writes.** Every one of these repositories gets
the context's hook, including definitions and workflows without managed
config, whose repo-local `models/` and `workflows/` paths the hook simply
never sends. Direct execution also builds a definition repository over the
auto-definitions directory as its primary directory. So each written or
removed file is classified by the directory it is in, not by the
repository's role (`config_staging.ts`):

- inside the managed config base, a managed-config definition or workflow,
  in `config--{model|workflow}--{name}` (and a vault config in
  `config--vault--{name}`, swamp-club#3257);
- inside a directory named `auto-definitions`, an auto-definition, in
  `definition--{id}`;
- anywhere else, a git-tracked file, which stages nothing. Its path change
  is declared `typed`, so a v3 unit does not refuse it either.

Evaluated definitions and workflows are always datastore files. The tier
comes from the default datastore layout (`DEFAULT_DATASTORE_SUBDIRS`);
honouring a repository's configured `directories` and `exclude` is left to
the opt-in. A record key is the file's path under the namespace root, from
its own tier's base (`config/models/...`, `config/workflows/...`,
`auto-definitions/...`, `definitions-evaluated/...`,
`workflows-evaluated/...`), never rebuilt from a name, so a file a cached
lookup found outside its type directory keeps its real key.

**The mapping.**

| Write | Typed changes |
|---|---|
| Definition or workflow `save`, managed config, name unchanged | `definition.create` put expecting the key absent; or `definition.edit` expecting the replaced file's digest, or absent when the file moved here from another key of the same name (a legacy uuid path), with a `definition.edit` tombstone of that key expecting it present. An unchanged save that does not write stages nothing |
| Definition or workflow `save` that renames | Batch 1: `definition.rename-to` put in the new name's partition, always expecting the key absent. Batch 2: `definition.rename-from` tombstones, expecting present, of the keys the save removed in the old name's partition, and of the target key itself when both names are stored at the same uuid path |
| Definition `save` into or out of auto-definitions | `auto-definition.save` put (no precondition) of the written file, `auto-definition.delete` tombstones of removed auto-definition files, and `definition.delete` tombstones (expecting present) of removed managed-config files. A put that gives a definition a new name commits at once, before the unit (below) |
| Definition or workflow `delete` | Per partition, `definition.delete` or `auto-definition.delete` tombstones of the files it removed, without a precondition. A removed file whose name is unknown stages nothing |
| Evaluated definition `save`, `delete` | `evaluated-definition.save` put and `.delete` tombstones in the behavior's partition, without a precondition |
| Evaluated definition `clearAll` | Per file, read before the removal, an `evaluated-definition.delete` tombstone in the behavior its raw `type` and `id` name |
| Evaluated workflow `save` | `evaluated-workflow.save` put in the workflow name's partition, and tombstones of removed files of that name; then, as later batches, tombstones of removed files, or of a same-key target, that declared another name, in that name's partition |
| Evaluated workflow `delete`, `clear` | `evaluated-workflow.delete` tombstones in the partition of each file's declared name; `clear` also tombstones run snapshots |
| `saveForRun`, `deleteForRun` | `run-snapshot.save` put and `.delete` tombstone in `run--{workflowId}--{runId}` |

Before a write, the repository reads (on v3 only) the bytes and the raw
`id`, `name` and `type` of each file the write replaces or removes: the
digest for an edit's precondition, and the name that tells a rename apart.
A fresh repository's id cache is cold, which is how every CLI command
builds one, so the name never comes from the cache. The definition
repository reads before `readMergeSource`, which removes a corrupt target.
Definition puts pass bytes, never a stream: a put with an `expect` never
supersedes an earlier stream put of its key, so a definition saved twice in
one unit would otherwise read the second save's bytes for the first put.
`cleanupOldPaths` returns the paths it removed, and staging runs outside its
catch blocks, so a refusal surfaces and a failed removal is never
tombstoned.

**A new name commits first (swamp-club#6370, swamp-club#6580).** A run by type
creates its definition and then writes data under the new id, and two paths
commit that data before the run's unit commits: the lifecycle intent
(`saveNow`), and the recovery that commits a killed command's finished
versions. Either one used to leave data under an id no definition held, so the
name was refused as `behavior_orphaned` from then on. So a save that gives a
definition a name it does not have yet, a create or a rename in either tier, is
its own commit at once (`commitClaim`), through the direct append `saveNow`
uses, and the file is written after it: a refusal changes no file. A first run
makes as many commits as before, one of them earlier. The early commit outlives
its unit: a run that is killed before it writes, or whose unit discards its
work, leaves a definition with no data, which the next run by that name uses.

The commit lands, is queued offline, or the save throws. It is not staged after
a failure, since a run would then commit data under an id whose definition never
lands. Only a record its writer cannot go on without, one of serve's own, asks
for that (`orStage`), and never for a name that is taken.

A rename spans two partitions, so it is two commits: the new name's, then the
old name's removal. Killed between them, the behavior holds both names until the
rename is repeated (`renamedFrom`), which `doctor datastores` says.

**The commit decides who owns a name.** The create lock is per checkout, so two
checkouts of one datastore can both find a name free, and nothing about the
partitions makes the two saves collide. So inside the commit section, where
writers are ordered, `DefinitionNames` (`definition_name_claim.ts`) judges every
name a commit gives a definition that its partition does not already hold at the
head. The name is taken when another live definition holds it: another id, or
the same id under another type, authored or auto. One definition in both tiers, a
promoted auto-definition or the copy a run keeps, is no conflict. A taken name
refuses the commit as `name-taken` and leaves nothing behind. What each writer
does then:

| Writer | On a taken name |
|---|---|
| `behavior create`, a rename | The error it gives when its first look finds the name. The holder's file is in the checkout by then |
| A run by type, `context.runModel` | Looks the name up again and uses that definition, with the type, access and global-argument checks any found one gets. If the holder is gone by then, creates again, at most `MAX_CREATE_ATTEMPTS` times |
| Serve's own records | Look the record up again (`findOrCreateRecord`). An admin or file grant whose name a behavior has is skipped with a warning |
| Config adoption | Leaves that file out and commits the rest ("Adopting config on v3") |
| A forwarded commit, each commit of a batch, a quarantine accept | `name-taken`, or `key-owned-elsewhere` when the file key is the same. The refusal does not say which definition holds the name, since the caller may not be able to read it |
| Outbox recovery, the offline flush | The create is dropped or rejected, and with it all that was recorded under its id, which nothing could ever read by name |

Creates in one process queue on the name (`definitionNameLockKey`), as do
serve's own saves and forwarded ones.

Before swamp-club#6580 the rule covered auto-definitions among themselves, and an
authored definition could take an auto-definition's name and shadow it. It no
longer can. To take such a name over, give the file the auto-definition's id,
which keeps its data and needs the same type, or delete or rename the holder
first. Nothing already stored is changed: two definitions an older swamp left
under one name both stay, can be edited and deleted, and are listed by
`doctor datastores`. The authored one still answers to the name.

What the log cannot show is judged by this checkout's copy: a commit whose body
no longer reads, or content missing or damaged in storage. The copy counts for a
damaged commit it applied before the damage; one it never applied leaves the
name with whichever of the copy and the rest of the log holds it. No other name
is blocked.

**Limit.** The name of a definition stored under its id, whose content neither
storage nor this checkout's copy has, cannot be known, so another definition may
take it. Refusing instead would let one lost file block every new name for the
whole team. The same holds for the file a damaged commit wrote, when this
checkout never applied that commit: its partition is known, the file and its name
are not. A command warns once for each, and `doctor datastores` lists each as
needing repair.

An older swamp writing straight to the datastore, or an older serve, does not
apply the rule.

The check reads the names in the definition commits this checkout has not
applied and applies only those that bear on the name, once ahead of the commit
section and again inside it.

The rule has a closed list of exceptions, `TYPES_NAMED_WITHIN_TYPE`
(`control_plane_types.ts`), which the commit, outbox recovery and serve all read
through `isTaken`. Swamp creates records of these types through a lookup by type
and name together, which never sees a definition of another type, so each is
judged against its own type alone. A hub keeps a member and that member's shares
under the member's name, a user's behavior may already be called `leases` or
`pending`, and recovery after a crash must not drop a grant because a behavior
has its name. Any other type, one added later included, is judged against every
type. A rules test ties the list to the lookups in the source.

**What a refused create leaves** (swamp-club#6615). A create that a run queued,
offline or before a crash, can be refused for good after its files are in the
checkout. The outbox records each one in `outbox_refused_creates`, in the
transaction that rejects or discards the entry:

- **Refused**: another behavior has the name, or an admin discarded it.
- **Stopped**: rejected for any other reason that is not retried.
- A moved head or a sequence gap records nothing: the definition is in the log.

`refreshRefusedDefinitions` reads the set after every outbox recovery and
catch-up, from the outbox and this checkout's copy of the log, never from
storage or serve. Without refusals it is one lookup in the outbox. What each id
gets:

| The id | In lookups | A run by its name |
|---|---|---|
| Refused, no data in the log | Hidden: definition file, data, runs | Uses the holder of the name, or makes a new behavior |
| Refused, data in the log, name free | The data is shown, the definition is not | Online: saves the definition first, then runs, and says `Brought back`. Offline: refused |
| Refused, data in the log, name taken | The data is shown, the definition is not | Uses the holder of the name |
| Stopped | Shown | Refused (`definition_create_refused`), with the reason and the way out |

- **Bringing back** uses the content swamp last queued for that id, with the
  run's arguments on top, never the file as it stands. A file that matches
  nothing queued was edited, so the run is refused and names the file.
- A definition the log has ever had is not brought back: it was deleted.
- **No data without a definition.** A data commit under a refused or stopped id
  is refused before it is written or queued, whatever asked for it.
- An offline create of a name this checkout had refused before still runs, with a
  warning that it may be refused too.
- The hidden data is left out of catalog reads, of the walks over data files and
  of the lists of runs. Upkeep still sees it: rebuilds, and the reaper by run id.
- The set is kept per checkout and namespace: one namespace's refresh says
  nothing of another's.
- **An outbox that cannot be read** (swamp-club#6652) leaves the set unknown. A
  context that does not hold the writer lock warns once and reads on; what was
  known stays hidden. A writer stops, and until a refresh succeeds nothing is
  recorded under any behavior (`refused_creates_unknown`) and a prune leaves out
  every orphan and refuses `--include-others`. A definition can still be
  created, but its run is refused. A newer outbox schema and a failed read of the log stop a reader
  too. Catch-up reads the set again while it is unknown.
- Each refresh takes a number before it reads, and one older than the last
  published is dropped, also when it failed.
- A run whose data is under a refused id with no readable queued copy, or one of
  another type, is refused and says so. Nothing is guessed from the file.
- `catalog_refused_reads_rules_test.ts` lists every catalog query, every caller
  of a shared one and every definition read, and whether it leaves these out.

Limits:

- The leftover files stay on disk, hidden. Nothing deletes them on purpose: the
  lookups do not need it, and it would be the one step that deletes a member's
  files. A full rebuild of the read model removes them, as it does any file no
  commit owns.
- That rebuild also removes a leftover someone edited by hand. The edit is lost;
  the content swamp queued stays in the outbox.
- An older swamp in the same checkout sees the leftovers, and can still record
  data under them.
- `doctor datastores` lists data a member recorded under an id whose definition
  never landed, and who can bring it back. Where `models/` is not in the
  datastore, it lists only what this checkout had refused, since another
  checkout's `models/` may hold the id.
- Lookups on serve are unchanged: only a member's checkout holds refused creates.

A definition whose name cannot be a file name is stored under its id, so only
its content says the name. The check reads the newest committed content of all of
them at once, from the log and the compacted base (`definitionOpsAfter`,
`baseDefinitionRecords`), since it holds the writer lease meanwhile; it opens a
file only when the store does not hold its content inline.

When a compaction folded a partition the check needs, applying it loads the
whole base, which leaves the read model incomplete. The check then catches up in
full: an incomplete index cannot show that a name is free, and a serve would
answer 503 until something else caught up.

A create commits through the unit staging would use (`boundTypedStager`): a use
case may have opened an unbound unit inside the v3 one, and the direct append
alone looks only at the innermost.

**Preconditions.** Only authored managed-config definitions and workflows
carry them, so a concurrent edit or create from another checkout is refused
(`expect-failed`) rather than silently overwritten. A create expects the
key absent and an edit the replaced bytes' digest. A delete expects nothing
from the repository, so a local file out of step with the store stays
deletable; a user's delete of a definition another checkout changed expects
the version the user started from (below; a tombstone may expect `present`
or a digest since commit store schema 11, swamp-club#4097).

**The version an edit started from (swamp-club#4097).** The repository reads
its prior after the command's catch-up, which has already written another
member's change over the checkout's file, so that prior would let a stale
edit through: two checkouts load `deploy`, A saves, and B's later save
expects A's bytes and replaces them. So each checkout keeps its
`ConfigEditBases` in the read model's state (`config_edit_bases`, state
schema 9): for every managed-config record a catch-up rewrote or removed
with another writer's bytes, the digest the checkout's file held before
(`SqliteReadModel` reads it just before it writes or removes the file, in
the catch-up's transaction). Only the first commit in a catch-up that
changes a record's bytes counts, since a later one replaces a version the
catch-up itself wrote; a commit that leaves the bytes as they are (the
checkout's own, replayed by its next command), a file the guard keeps, and
a record the checkout held no file for record nothing, so a freshly joined
checkout's edits start from the head. The first recorded base wins. A base holds
across commands, a reset included, until the user loads the definition
(`behavior`/`model`, `workflow` or `vault get`, or an editor-mode `edit`,
which copies the checkout's current file into the editor: `markConfigLoaded`) or a user's
edit in the checkout commits the record (a system rewrite leaves
it), so retrying a refused edit unchanged is
refused again, and a command in between that reads something else does not
move the base. Inside a user's edit or delete (`runAsUserConfigEdit`, opened
by the CLI's `behavior`/`model`, `workflow` and `vault` edit and delete or
remove commands), the commit-log unit replaces a `definition.edit` put's expectation, or
gives a `definition.delete` tombstone one, with that base. Outside it
(a type upgrade's rewrite, a migration, an adoption, serve's own handlers)
the save-time prior stands: those writes have no version a user started
from, and serve's files are always the head. A rename's or move's
tombstone of the old key expects the base too.

The unit commits each partition on its own, so a refusal at commit comes
after the command's other partitions landed: a behavior delete removes its
outputs and data, and a workflow delete its runs, before the definition's
tombstone. A workflow delete removes its runs in batches of
`WORKFLOW_DELETE_RUN_BATCH` (50). Through serve each batch is a root unit of
its own that takes the sync gate, commits and pushes, so other writers wait
one batch rather than the whole delete, and a `workflow.delete.part` frame
reports progress past the v3 reply hold. The evaluated workflow and the
definition go in a last unit after every run batch has committed, so a
delete that is cancelled or fails part way keeps a working workflow with its
remaining runs, and running it again finishes. Because the gate is released
between batches, each batch rereads the runs it removes and the last unit
rereads the definition while they hold it: a run serve now drives or that
holds a decision stops a delete that did not need `admin` at its start, and a
rename stops it before the definition goes. Every run record is read
before the first batch, so a record that does not load fails the delete
with nothing removed. A unit's flush appends one group per pass on a sink
that cannot batch and checks distinct partitions against a set, so a unit of
G partitions makes partition comparisons linear in G. So
every user delete, and every edit whose content came on stdin, first
checks its target (`assertConfigEditCurrent`, `startConfigEdit`,
`CommitLogEngine.staleConfigEdits`): a base of
the definition's partition that is no longer the commit store's version
refuses the command with `config_edit_conflict` before it changes
anything; a rename then never creates its new name.

In a checkout written through serve whose command reached serve
(`CommitLogEngine.reachedServe`), an edit skips that local refusal: serve
decides the caller's grant before the base, so a caller without the grant is
refused `forbidden` and never learns who changed the definition or when, and
one with it gets `config_edit_conflict` from serve. Offline, or with no
contact, the local refusal stays. A delete keeps it, and in a serve-mode
checkout first sends `POST authorize` (swamp-club#4454): one output removal,
one removal per data name, and the definition's tombstone last, within serve's
caps (16 commits, 64 ops, the body under 256 KiB), which serve runs through
`authorizeCommit` and appends nothing. Names past the caps are judged at
commit.
A refused one stops the delete before anything is removed. A serve without
the route answers 404 and the delete runs as before; a grant revoked between
the check and the commits can still leave part of a delete.

The extension lockfile's put expects the lockfile record the commit store
held when the transaction hydrated (`CommitLogEngine.storedVersion`,
`SqliteCommitStore.recordSha256`; not the read model, which applies this
process's own earlier commits only at its next catch-up, nor the checkout's
file, which may be out of step), then each version the transaction
published. It is a race check: a
lockfile change merges entries into the caught-up file, so only a change
another checkout landed meanwhile is refused, and the transaction records
the change as unpublished for the next extension command to replay.

A refusal of any of these is the user's error `config_edit_conflict`
(`ConfigEditConflictError`, `configEditConflictOf`), translated where it is
shown: the CLI's error output (log mode: one line; `--json`: `code` and
`conflicts`, each `{kind, name?, key, changedBy?, changedAt?}`) and serve's
reply for a write whose commit failed (`replicationErrorForClient`). It
names the definition (or the lockfile), who changed it (the commit's
principal, else its writer's host: solo commits carry no principal) and
when, from the last 200 commits of the partition or serve's
`precondition_failed` reply, and says how to go on: load it again,
re-apply the change and save again, or for the lockfile pull and retry.
The refused edit's file is put back by the dropped-work recovery
(swamp-club#3553).

An editor-mode `edit` (swamp-club#4107) is a user's edit like a piped one.
It loads the definition, opens the editor on a private temp copy, and once
the editor closes saves the copy through the same path as stdin: the same
validation, rename rules (a rename made in the editor is allowed) and
`assertConfigEditCurrent` check, inside `runAsUserConfigEdit`. The editor
runs before the command opens its unit of work, so no root is held while a
person edits; a change another member commits meanwhile refuses the save.
An unchanged copy saves nothing; a refused save keeps the copy and names it.
Swamp waits for every editor (GUI editors get their wait flag) and refuses
launchers such as `xdg-open` that return at once. Only files that are not
stored records (an extension workflow's source, a legacy link) still open in
place, and nothing is committed for them.

Limits:

- A tombstone of a move from a legacy key expects only `present`, so it
  cannot detect a stale edit of the file it replaces.
- A local file out of step with the store (a hand edit, a write by a
  hook-less command) makes the next save's precondition fail until the read
  model catches the file up. A rename of a name v3 never saw lands its first
  commit and refuses its second.
- A base is set only by a catch-up. An edit prepared from a file older
  than the checkout's (copied out before an earlier `get`, say) starts from
  the version the checkout last showed, not from that file.
- An edit sent with `--server` reaches serve's own handler, whose base is
  serve's file at save time: only a change another writer lands between
  that read and the commit refuses it. Team members edit through
  serve-mode checkouts (#3985), which keep their own base.
- A delete forwarded to a serve older than schema 11 is refused by that
  serve's parser and nothing is written: upgrade serve first.
- v2 `managedConfig` has no preconditions: the last writer wins.

Auto-definitions, evaluated definitions and workflows, and run snapshots
carry none: every direct execution rewrites an auto-definition, and the
others are derived files that hook-less commands also write.

**Renames.** A rename spans two partitions, so it is two batches, and the
unit commits partitions in the order each was first touched, so the new
name lands first. No use case touches the old name's partition earlier in
the same unit, which that order relies on;
`integration/datastore_v3_config_staging_test.ts` pins it. A crash between
the two commits leaves both names, and the definition resolves by id. For a
same-key rename the store holds two live records of one key, and the read
model's ownership rule ("Keys two partitions write" in "v3 read model")
keeps the file with the new name's bytes.

The two commits are not atomic, so another checkout can edit the old name
between them. Its edit expects the bytes the old partition still holds, so
it lands. For a same-key rename the old name's edit is then the newest put
of the key, and the rename's tombstone, which follows it, removes the file
while the new name's record stays live. Replaying the feed gives the same
result, so every checkout agrees, and the next save of the new name
restores the file. This is accepted: the same race loses one of the two
changes on v2, and closing it needs a commit spanning both partitions.

**Directory removals.** `clearAll`, `clear` and `deleteForRun` remove whole
directories. On v3 each lists its files first and stages one tombstone per
file, finding each partition from the raw YAML fields (and a legacy file
name's uuid), never a schema parse, so a file another swamp version wrote
is still found. A file that names no valid aggregate (a missing or
non-UUID id, an invalid behavior type), or a run directory that is not a
UUID, stages nothing: no repository ever put it, and run GC must not abort
on a stray directory. Neither `clearAll` nor `clear` has a production
caller.

**Writers with no hook.** These write the same files through repositories
built without a hook: CLI `behavior create` and `behavior edit` and `workflow
create`, `behavior evaluate` and `workflow evaluate`, and serve's
`migrateGrantDefinitions`. On v3 their typed changes stage
into the commit-log unit around them (swamp-club#3279, "v3 opt-in"), and
`runManagedConfigMutation` stages no bulk change there: it has no sync
service.

**The gate.** `integration/datastore_v3_config_staging_test.ts` runs the
four repositories on v3 in a commit-log root, solo and namespaced, and
compares a caught-up read model's files with theirs for every path above:
including same-key renames, a cold repository's rename, a save across
tiers, a git-tracked write that stages nothing, and run snapshot removals
of a stray and an empty run directory. It also covers a rename's commit
order and crash states, a stale edit, a concurrent create, and a file out
of step. Dropping any staged change fails it.

#### Workflow run and vault config repositories (swamp-club#3257)

The third staging group: `yaml_workflow_run_repository.ts` and
`yaml_vault_config_repository.ts` stage typed changes for every write they
make on v3, through the same two calls. v2 does not change: every read a
typed change needs runs behind `typedStagingActive`, and every builder
inside `stageTyped`.

**The mapping.**

| Write | Typed changes |
|---|---|
| Run `save` | A `run.create` put of the record when the file was new, else `run.update`, in `run--{workflowId}--{runId}`, with no precondition. The content is a stream of the written file |
| Run `deleteAllByWorkflowId` | One `run.delete` tombstone per run record the directory held, listed before the removal, each its own batch |
| Run `deleteOlderThan` (GC) | A `run.delete` tombstone of each record it removes, terminal or unparseable; a dry run stages nothing |
| Vault `save` | #3256's `definitionSaveBatches` with kind `vault`: a `definition.create` expecting the key absent, a `definition.edit` expecting the replaced bytes' digest, or a rename as two partitions (the path is by id, so a vault rename is always a same-key rename). A save of the bytes the file already held stages nothing |
| Vault `delete` | A `definition.delete` tombstone in the partition of the name the file declared, when the removal happened |

The record key is the file's path under the namespace root:
`workflow-runs/{workflowId}/workflow-run-{runId}.yaml` and
`config/vaults/{type}/{id}.yaml`.

**Run records.**

- A run is saved many times in one unit, so its record is a stream put
  with no `expect`: the unit elides each earlier save still unread, and a
  flush commits the last one, under that save's intent (`run.update` after a
  `run.create` in the same unit). A put with an `expect` is never elided.
- No precondition: a run has one writer at a time under its lock, and
  cancel, recovery and the reapers rewrite the record as well as the run,
  so a digest would refuse the next save whenever the local file is out of
  step with the store.
- Removals find runs by directory and file name. A workflow or run id that
  is not a UUID stages nothing (no repository put it), so GC never aborts on
  a stray file. A record a hook-less write truncated is still tombstoned.
- Run logs and the run indexes (`.runs-index.json`, and the
  `.runs-index.lock` beside each) are local-only: the
  executor writes the log under the repository's own `.swamp`, whatever the
  datastore, and the indexes are a local cache. Neither stages anything;
  run GC and `deleteAllByWorkflowId` remove logs where runs write them
  (swamp-club#3266) with no signal.
- A run's snapshot is #3256's (`run-snapshot.*`, same partition).
- A run's step starts (`run-start.*`, same partition) live under
  `workflow-runs/{workflowId}/starts/{runId}/`, where a directory listing of
  run records, which reads only `workflow-run-*.yaml` files, never meets them.
  Each is a direct append, never staged; removals of the run tombstone them.

**The `bulk` mapping.** Neither repository stages a `bulk` change on v2.
`deleteAllByWorkflowId`'s directory removal, the only directory mark,
becomes one tombstone per run record listed before the removal.

**Vault configs.**

- Only managed config makes a vault config a datastore file. A repo-local
  `vaults/` file is git-tracked and stages nothing, which includes the
  default vault `repo init` writes (swamp-club#3259): a new repository has
  no config tier. A default vault saved under managed config names no host
  path, so none reaches a commit.
- The typed change carries exactly the YAML the repository wrote. Secrets
  are the vault provider's, written under `.swamp/secrets` with no hook, so
  none ever reaches a typed change. A registry vault type that keeps a
  token in its config file already syncs it on v2; v3 carries no more.
- A migration to another type saves the new type's path (a create) and
  deletes the old one, both in the vault name's partition.

**Writers with no hook.** These write vault configs without a hook: `repo
init` (repo-local, as above), `datastore setup`
(`src/libswamp/datastores/setup.ts`, `src/cli/commands/datastore_setup.ts`),
the CLI's fallback repository in `src/cli/mod.ts`, serve
(`src/cli/commands/serve.ts`), and the `vault create` and `vault edit`
fallbacks when no repository is injected. Inside a v3 root their typed
changes stage into it (swamp-club#3279); `repo init` and `datastore setup` run
before the v3 datastore they create exists.

**The gate.** `integration/datastore_v3_run_staging_test.ts` runs the run
repository on v3 in a commit-log root, solo and namespaced, and compares a
caught-up read model's run records with the repository's for every path
above. It also runs the `workflowRun` use case on a v3 context: the unit
commits a succeeded, failed, suspended and cancelled run and discards an
early stop; and after a real `version-live` refusal and an `expect-failed`
one, the committed record has the step that wrote the refused data failed,
as does a later unit's save of the run. Without `onRefused` no run record
commits. `integration/datastore_v3_vault_staging_test.ts` covers create,
edit, an unchanged save, a rename's commit order, a migration, the default
vault, delete, a stale edit, a secret and a repo-local config that commit
nothing, and v2 reading no file. Dropping any staged change or rule fails a
gate.

### v3 read model (datastore rework Phase 3)

swamp-club#3239 adds the read model: it brings one checkout's local files, a
v3 catalog and an index of live records up to date with `commits.db`. It is
dormant: nothing in production opens it, and
`integration/datastore_v3_rules_test.ts` keeps it inside the v3 directories.

**Ubiquitous language.**

- **Read model**: the local files, catalog and index that behavior code, CEL
  `.path` and queries read. It is a cache of the commits, rebuilt from them.
- **Cursor**: how far this checkout has caught up with the store-wide change
  feed (`changesSince`).
- **Applied seq**: the last seq of a partition this checkout applied.
- **Live-record index**: each partition's present records, with their digest
  and `BlobRef` (or an inline marker). `chunksInUse` gives the chunks behind
  one checkout's present records. Chunk garbage collection does not use it:
  a checkout catching up from the start needs every chunk any commit names
  (see "v3 chunk garbage collection").
- **Checkout-copy guard** (swamp-club#3617): the check before an overwrite or
  removal that stores again, from the checkout file, committed chunks only
  that file may still hold whole ("Failures" below).
- **At-risk copy**: a checkout file the guard moved aside into
  `_read_model_v3/at-risk/` because the storage refused its chunks.
- **Unreadable record**: a key whose put could not be materialised because a
  chunk is missing, torn or damaged; its file is absent and reads of it fail
  loudly.
- **Removal candidate**: a key a reset keeps in `load_touched_keys`, for a
  compacted-base load to remove when the base does not show it.

**Port and adapter.** `ReadModel` (`src/domain/datastore_v3/read_model.ts`)
has `catchUp`, `catchUpPartition`, `liveRecords`, `chunksInUse` and `close`.
`SqliteReadModel` (`src/infrastructure/datastore_v3/sqlite_read_model.ts`)
implements it. It reads commits only through the `CommitStore` port, and a
fitness rule keeps `sqlite_commit_store.ts` the only code that writes the
commit tables or opens `commits.db`.

**Who writes local files in Phase 3.** Repositories keep writing local files
exactly as today. The read model applies commits to the same files, and
applying a commit twice changes nothing, so applying one this process just
made rewrites the same bytes. Moving repositories to materialiser-only writes,
with a fitness rule against repository file writes, is a later step. The read
model never calls a repository, and the commit-log unit of work never calls
the read model.

**What a materialised file keeps** (swamp-club#3693). Its bytes, and its
file access: whether it is executable (any execute bit on the writer's
file) and whether it is private (no group or other bits). Never a full
POSIX mode, an owner or umask bits. The writer records the access from the
stat it already takes when it stages a data version's content file
(`rawSource` in `unified_data_repository.ts`); metadata, markers, outputs,
definitions, runs and lockfiles are always plain. Every checkout derives the
mode from the one its own umask gave the new temp file
(`modeWithAccess`, `file_access.ts`): executable adds an execute bit
wherever a read bit is set, private keeps only the owner's bits, so a 0755
output is 0755 under umask 022 and a 0600 file never widens. The read model
applies it on every path that writes a file: a commit, the compacted base, the
check after a reboot and an unreadable record's retry, so the access is kept
wherever the read model keeps a put's content (`live_records`,
`load_records`, `unreadable_records`, `base_records`). A file the
checkout-copy guard keeps for its bytes is rewritten through a temp file
when its access differs, never chmodded by path. Only a put that records an access corrects a kept
file: a plain put, which every put before this change is, keeps whatever
mode the file has, as before. Private means no group or other bits, so a
writer whose umask is 077 records every output as private, and a group-only
file (0640, 0750) is plain or executable and takes the reader's umask.
Windows keeps no modes: a Windows writer records none and a Windows
checkout applies none. A rename of
a data name copies the bytes into a new plain file (`saveVersion`), so the
renamed versions are plain, locally as everywhere.

The field came with `commits.db` schema 7 (`base_records.access`): a swamp
at schema 6 would reject a put's `access` as an unknown field and call the
store corrupt, so it refuses the store as newer instead
(`datastore_v3_schema_newer`). The commit outbox, which holds the same commit
bodies, goes to schema 4 for the same reason, and `_read_model_v3.db` to
schema 7. All three are one-way. A plain put serializes as before, so commits
written before them read as plain files.

**Where its state lives.** Everything the read model keeps is in
`.swamp/_read_model_v3/`, built from the repository with
`readModelStateDir(repoDir)` (`swampPath`), never from the datastore resolver:

| File | Holds |
|---|---|
| `_catalog_v3.db` | The v3 catalog |
| `_read_model_v3.db` | The cursor, each partition's applied seq, the live-record index, and each data name's live versions with their metadata; since schema 5 (swamp-club#3617, one-way) `unreadable_records`, `at_risk_copies` and `written_files`; since schema 6 (swamp-club#3691) `checkout_filter`, which a reset never clears; since schema 7 (swamp-club#3693, one-way) the file access of each live, staged and unreadable record |
| `read_model.lock` | The lock that serializes catch-ups across processes |
| `at-risk/<storage namespace>/<sha256>` | Checkout files moved aside by the checkout-copy guard (swamp-club#3617) |

The issue that planned this suggested `_catalog_v3.db` beside `commits.db`.
It lives in the checkout instead, for two reasons:

- **The state is per checkout.** Several repositories can share one
  datastore. If they shared a cursor, the first to catch up would move it for
  all of them, and the others would never apply those commits. Today's
  `_catalog.db` is per repository for the same reason (`catalogDbPath`).
- **Record keys cannot reach it.** In solo layout the cache root is `.swamp/`
  itself, so a record key could name a file there. `_read_model_v3` is no
  datastore subdirectory, and the key guard below refuses every key whose
  first segment is not one. It is never synced: sync routes only datastore
  subdirectories, and a fitness rule keeps `_read_model_v3` out of
  `DEFAULT_DATASTORE_SUBDIRS` and `ALWAYS_LOCAL_SUBDIRS`. Git ignores it
  through `repo init`'s managed `.swamp/` entry.

**The v3 catalog.** `_catalog_v3.db` is opened with the existing
`CatalogStore`, unchanged, so it has the schema and query API data query
already uses, and no v2 code changes. Switching data query to it is the
opt-in's job. Rows are built from a version's metadata field for field as the
v2 repository's `catalogUpsert` builds them, with the behavior type and id from
the partition key. One difference: v3 keeps a version's tags in key order
(`dataVersionOp`), so the `tags` JSON can list keys in a different order than
v2 wrote them, with the same meaning.

**Commits to catalog changes.** `projectCatalog`
(`src/domain/datastore_v3/catalog_projection.ts`) is a pure domain service. It
reads names and versions from intents and metadata, never from record keys,
and gives the catalog actions v2 takes for the same change, with each touched
name's version changes (versions put, versions removed). It reads stored
versions only to reconcile a name, and then only the greatest live version
the commit did not remove, so applying a commit costs the same however many
versions the name has:

| Op | Catalog actions |
|---|---|
| `data-version` | Upsert the version's row. For a rename marker (`lifecycle: deleted` with `renamedTo`), remove the name's rows and forward it, as `rename()` does |
| Versioned `data.delete` or `data.gc` tombstone | Remove the version's row, then reconcile the name, as `delete(version)` and `collectGarbage` do: no live version left removes the name and its forward; a rename marker on top removes the name and forwards it; otherwise the greatest live version's row is upserted again, which restores a row an earlier rename removed |
| Version-less `data.gc` | Expiry (`removeLatestMarker`): remove the name's rows; its versions stay. An expiry after a versioned tombstone of the name in the same commit wins, as `delete(version)` then `removeLatestMarker` would; a versioned tombstone after it reconciles the name again |
| Version-less `data.delete` | Nothing: a delete of a whole name lists each version as its own tombstone |

The version-less tombstone rows are a contract with the commit-log unit of
work, which builds the ops: v2 expiry must become a version-less `data.gc`.
`integration/datastore_v3_read_model_v2_oracle_test.ts` holds the projection
to v2: a v2 repository saves, deletes, renames, expires and garbage-collects,
each step's file changes become one commit, and the read model's files and
catalog must equal v2's.

**Applying a commit.** Commits are applied in landing order. A commit at or
below its partition's applied seq is skipped (`catchUpPartition` applied it
already). Within one partition, positions in the change feed grow with seqs,
so that alone keeps a catch-up from rolling a file back to an older put of
the same partition. Across partitions it does not: see "Keys two partitions
write" below. A commit's
ops see each other's effects, so only each key's last put or tombstone is
materialised, removals before writes, so a removal can clear the path a write
needs (a put of `data/x` beside a tombstone of `data/x/y`); a pooled removal's
empty directories are cleaned before the page's next put for that reason.
Effects come in a fixed order:

1. **Files.** A put is written under the namespace's cache root: inline
   bytes, or streamed from `ChunkStore.read`. The content goes to a temp file
   that is renamed into place, so a reader sees the old file or the new one.
   It is not synced: see "Durability across reboots" below. A tombstone
   removes the file, ignores one already gone, and removes empty directories
   up to the root. A directory at a tombstoned key (a name directory) is
   removed only when empty. Every path passes `assertContainedPath` and the
   symlink check `assertSafePath` makes; within one exclusive section a
   directory's real path and whether it is a directory are looked up once
   (`PathCache`). A removal forgets only what it falsified: the removed file's
   facts, and every fact at or under a directory the cleanup removed, in one
   pass over the cache per cleanup. That pass is taken only while the cache
   holds at most 64 facts per directory forgotten; past that the cache is
   dropped instead. A full recovery is one section, so its cache holds every
   file the rebuild wrote, and a pass per one-at-a-time removal there was
   quadratic (a rebuild of 81k writes and 7k removals ran for over 26 min);
   a pooled page's cleanup forgets many directories against a page's facts
   and keeps the pass (swamp-club#5317). On a root that may fold spellings, or
   once a link is seen, a removal forgets everything, since another spelling's
   facts would be keyed differently. Moving a file aside or losing a pooled
   write forgets everything too. `PathCache` also keeps
   existence facts, so an absent path costs no probe: a directory an
   `lstat` found missing holds nothing until the section next creates
   something, and a directory the section created holds only the names it
   wrote (or queued; a probe that meets a queued write waits for it). They
   assume, as the rest of the cache does, that no other process writes into
   the tree within one section. Names are compared exactly only on a root
   known to fold no spelling; elsewhere only plain ASCII names are compared,
   without case. No fact comes from a directory listing, and a path no fact answers
   is probed. A fact never hides a link: a known kind comes only from an
   `lstat` that noted any link it met, or from the section's own write, so
   the pool drains whole and the lookahead holds as soon as a link is seen.
   The temp file gets the put's file access before the rename (see below).
2. **Catalog.** The projection's actions.
3. **State.** One transaction holds the index changes, the live versions, the
   ownership of each file the commit wrote or removed, the keys it wrote or
   removed without a sync, the partition's applied seq and, from `catchUp`,
   the cursor. Neither the cursor nor an applied seq moves back.

Commits are applied a page at a time (`pageSize`, 500 by default): each
commit's state transaction is a savepoint in one transaction for the page,
which commits after the page's files are written. An apply error at commit k
keeps the commits before it, and the error is rethrown. The page's catalog
actions are held and applied in one catalog transaction after its files and
before its state (swamp-club#3803); a crash between the two leaves the catalog
ahead, and the page is applied again. A removed version recomputes its
group's latest flags in one SQL statement, from the group's maxima, rather
than reading the group's rows.

**Turns for the event loop during long work (swamp-club#4980).** A boot's
recovery and catch-up run on serve's main event loop, with the writer lease's
renewal timer armed, so no synchronous stretch may outlast a slice
(`RECOVERY_SLICE_MS`, 50 ms; `recoverySliceMs` in tests), sized for a slow disk
and CPU rather than a laptop. The page loop, each commit within a page and each
key within a commit, the tail-net plan, the scan's directory walk and key loops,
the history's partitions, the restore and the reproject's partitions yield with
a `TimeSlice` between units of work, and a page whose catalog commit spent a
slice commits its state a turn later; every one of them stays inside the read
model's exclusive section, so a catch-up a timer starts queues behind it, and a
reader waits out a reproject or a clear in progress (`#pageInFlight`) as it did
when the loop never yielded. A page's catalog changes commit in transactions of
about one slice each (`V3Catalog.commitBatchInSlices`): steps are applied in
order, one commit's actions never split, and a reconcile of cleared names runs
in groups of at most `RECONCILE_ROWS_PER_TRANSACTION` (1,000) version rows, each
group landing whole in one transaction; a single name above the bound stands
alone and can still exceed it. Dirty names are forgotten only by the step after
their reconcile, so a crash between transactions leaves them dirty and the next
recovery converges; a reader of the catalog outside the read model may see a
page's commits land over several transactions, but each commit whole and each
name internally consistent. A full rebuild's catalog clear runs the same way
(`V3Catalog.clearInSlices`), walking the catalog's key in pages: the generation
advances only in its last transaction, so a crash part way leaves the generation
as it was and every name it cleared rows of dirty, which the next recovery
repairs; a reader outside the read model may see a name with some of its
versions cleared, as it may during the rebuild's replay. Serve also brings its
own copy's commits.db to this swamp's schema before taking the writer lease
(`migrateV3CopySchema`), under the copy's restore lock and only when no
sidecar's presence names the copy, so a schema migration that scans the store
never runs while the lease must renew; a copy then restored from an older
lineage is migrated again when the restored file opens, under the lease, and the
shared filesystem commits.db keeps its migration where it was, at the fence read
before the lease. The first lineage a node writes after such a migration may
start with a full snapshot.

**Net replay (swamp-club#3803).** A catch-up from the start of the feed (a
first clone, a restore, a rebuild after a reset) reads the feed once first, up
to a bound fixed then, and runs `decideFile` over each key's changes to find
the content still on disk at the end (`NetReplayPlanner` in
`materialisation.ts`). The replay then leaves off disk a write a later change
up to the bound replaces or removes, and a removal of a file it never wrote.
Ownership, the record index, catalog actions and the cursor are recorded as
in a full replay, and the path checks run for every change. A key skips writes
only when its top directory was absent before the catch-up and no other key
the first pass read is its path prefix or lies under it, so its file can never
decide another key's file and directory conflict, and no other key's directory
differs from one of its own only by case or composition, since whichever write
makes a directory spells it. Managed config files are the exception to the
absent directory (below). For every other key a recovery, a partition
catch-up and the rest of a catch-up that meets a compacted base after it has
applied commits replay in full, and so does one resumed after a crash: from
the bound on, every file is where a full replay leaves it. On the dogfood
repos a clone wrote 13.7k files instead of 40-48k.

**Managed config stays put in a replay (swamp-club#6307).** The config
poller, the workflow watcher and definition loads read `config/` while a
replay runs, and a follower whose copy is restored replays in place under a
running serve. So a catch-up that starts with the index incomplete (after a
reset, in a full recovery, or resuming either) leaves a `config/` file as it
stands until the last change the plan holds for it: it skips each write a later
commit replaces and, for a key that ends written, each removal before that
write. The last change always runs, through the checkout-copy guard, so a
definition deleted for good is removed and never reappears on the way. This
applies only to a key the read model showed, whose file stands under the key's
own spelling, or whose path holds nothing: a file it did not put there replays
in full, as does a key the prefix, case or composition rules exclude, judged
against every config key the state shows and not only those the plan names. A
key left in place stays a removal candidate, so a newer compacted base met part
way, which no longer holds it, still removes its file.
Where no net plan covers them, `#planConfigNet` reads the feed once more from
the cursor and holds only `config/` keys. A key left in place is not listed as
unsynced: the state then names an older version than the file, and the reboot
check would put that version back. A file already at its latest version records
no edit base, since the replay did not replace what the user saw.
In such a replay `auto-definitions/` and the data files still step through
their history, a data name's `latest` marker among them, so a read of latest
meanwhile can return an older version. A catch-up that does not start over
leaves the files this process wrote in place ("Files this process wrote stay
put" below).

A catch-up from a later cursor nets its tail too (`#planTailNet`, for a tail
of `TAIL_NET_MIN_COMMITS` to `TAIL_NET_MAX_COMMITS` commits, so a write's own
catch-up still reads only its new commit): it leaves off disk a write a later write of
the key in the tail replaces, under the same path-prefix rule, but never skips
a removal, and only for a key the read model owns a file for or whose path
holds nothing, since its files are already on disk. A catch-up's page runs up to
`POOLED_WRITES` (16) inline writes and removals at once when its batch does not
sync; any other change to the disk that could meet one (a removal, a write at,
above or below its path, or under a directory it makes) waits for it first, and
a page with a failed pooled write or removal rolls back whole, as after a crash.
A pooled removal leaves its emptied directories pending: they are cleaned, a
level at a time with the deepest first (`cleanupEmptyDirsTogether`), before
the page's next put, at its barrier and on its apply-error path, so the end
state is that of each removal cleaning up after itself. Removals outside a
page's apply (recovery, the sweeps, the base load) and any batch that syncs
remove and clean one at a time, as before. A page that rolls back replays its
commits over removals that already landed, so where keys meet as file and
directory a put refused the first time can land on the replay; that holds for
pooled writes and removals alike.

**Fetching chunks for a page (swamp-club#4457).** Before a page applies, the
read model fetches together every chunk the page's writes will read: puts of
keys the checkout projects, less the writes a net replay skips
(`#prefetchChunks`); a compacted base load does the same for its staged
files. A replay, recovery included, fetches this way too, so a fresh clone or
a recovery no longer reads a member's large outputs one chunk at a time. A
serve-backed copy keeps no chunk it fetched once the files made from it are
durable (`CachedServeStorage.releaseFetched`, after each page's barrier):
serve holds them, and a later read fetches again. A chunk the checkout stored
itself, through `put` or a chunk stage, is never released, so an unsent
offline commit keeps its chunks.

**Missing chunks are not asked for twice (swamp-club#5219).** The hashes a
batch read reports missing are kept until the page's `releaseFetched` (or 60 s,
`MISSING_CHUNK_MEMORY_MS`, if the page fails first), and a read of one in that
time answers missing without a single `GET chunks/{sha256}`: the write records
the file unreadable, as a single 404 would, and the next catch-up's unreadable
retry reads it once it is there. A hash leaves the set as soon as it is fetched
or stored here. On serve, a chunk storage lacked is answered missing for 15 s
(`ABSENT_CHUNK_TTL_MS`) without another storage read, on `GET chunks` and
`POST chunks/batch` alike. The vouch runs first, so a refused chunk never
reaches the cache, and a chunk this node stores (carried by a commit, uploaded
or in an accepted change, once its batch commits) is readable at once; one another node stores is readable once the
entry expires. Commits land only once their chunks are present, so an absent
answer concerns a chunk that is truly missing, as the bodies of an injected
seed were (4,490 single 404s and 287 s on a returning member).

**Reading ahead on a storage without a prefetch (swamp-club#5221).** A
storage that cannot prefetch into a cache of its own (the bucket storages of
the GCS and S3 extensions) would be read one chunk at a time, a round trip
per body. `ChunkStore.prefetch` reads ahead for it instead (`ChunkReadAhead`):
at most `READ_AHEAD_CONCURRENCY` (16) gets at once into memory, and none once
held and in-flight bytes would pass `READ_AHEAD_BYTES` (64 MiB), so the rest
are read on demand. A read takes a held chunk and checks its size and SHA-256
as it checks a chunk it gets; a get the storage answers with nothing is held
as missing and reads as `ChunkMissingError`. `releaseFetched` after each
page's barrier drops what is held, and so does the end of each read-model
run. On a replay the difference from a native prefetch matters: a native
prefetch takes every put, while the read-ahead takes only puts whose key's
path holds no file, so a rebuild over an intact checkout reads no chunk.

**Missing chunks, once per run (swamp-club#5221).** A chunk a read found
missing is remembered for the rest of the read-model run (a catch-up or a
recovery) and forgotten when it ends. A later put naming it fails with the
same `ChunkMissingError` without a read, so it is recorded unreadable exactly
as before, and the prefetch leaves it out. The next run, or the unreadable
retry, reads it again, so a chunk stored meanwhile is found.

**Netted base load (swamp-club#3916).** A net catch-up that meets a compacted
base before applying anything plans the base and the tail after it together.
After staging the base, it seeds a `NetReplayPlanner` with each staged file's
ownership (`seed`), reads the tail once from the point to a bound, and lets
the load leave off disk each base file a later tail change replaces or
removes, under the same directory and prefix rules. The same plan is the
tail replay's net plan, so the replay also skips the removal of a file the
load never wrote. In a replay the load keeps managed config files in place by
the rule above, whatever the length of the tail: it neither writes one the tail
replaces nor removes one the base lacks and the tail writes. The state, index
and catalog take the whole base as before. A skipped file always has a later tail change at or below the bound,
which the replay applies after the load: a crash in between resumes the
replay at the point, where that change still is. A load retried after a
crash finds its own written directories present, and loads those in full. A
property test (`datastore_v3_net_replay_property_test.ts`) holds a netted
base load plus tail to a full one, with crashes at the load's barrier and in
the tail.

**Readers of a checkout another process writes.** A reader skips catch-up
there, since the writer's files are newer than the commits it would replay,
but only once the read model is complete. Until then a catch-up is running or
was cut short and the files may be between two commits, so the reader waits
for `read_model.lock`, the OS lock every catch-up holds and a crashed process
releases, up to the lock timeout, then finishes the catch-up if the read model
is still incomplete. A wait that runs out fails with
`datastore_v3_read_model_busy` (exit 75) and reads nothing.

The writer itself can leave the read model incomplete mid-command: a reset
(a regenerated catalog) or a compacted-base load ahead of a partition catch-up
clears the complete mark, and only a catch-up of the whole feed sets it again.
That was not cut short, and replaying the feed then would put older commits
over files the writer is still writing (swamp-club#4277). So the reset and the
base load record the pid of the process that cleared the mark
(`incomplete_pid`, an integer in the state's `meta`, so no schema change), and
the end of a whole-feed catch-up removes it. A reader whose lock wait ends on
a read model the live writer left incomplete (the pid in the writer-checkout
record) reads the files as they are. Any other incomplete state is finished as
before. The pid alone is enough: a writer catches up in full under the lock
when its command starts, so an incomplete state older than the writer is
completed before a reader can see that writer. After that only the writer, or
a reader alive at the same time with another pid, can leave one. Two processes
in different pid namespaces sharing a checkout could share a pid. A reader then
reads the files as they are, which is the rule above for a live writer and
never a replay over one. A live writer's own catch-up can also fail partway
after its base load, such as serve's on a network error: serve keeps running,
and the mark stays cleared under its pid. Readers then read the files as they
are, which may lag the feed for other partitions until the writer's next
catch-up of the whole feed succeeds. That trade is deliberate: finishing it
would mean replaying over a writer that is still writing.

Each effect is idempotent, so catching up again from the unchanged cursor
redoes the effects of a crash anywhere. That is not always a repair on its
own: a replay can overwrite the only good copy of a chunk the datastore lost
or tore, and a commit whose chunk is gone cannot be materialised. The
checkout-copy guard and unreadable records (under "Failures" below) cover
those; what neither can repair is reported by `doctor datastores`. The index
and the cursor are never ahead of the files. Calls queue in the process, and an exclusive OS lock on
`read_model.lock` serializes processes, so a slow catch-up cannot rewrite a
file a faster one has removed.

**Durability across reboots (swamp-club#3337).** The read model must never
trust a commit's files while a crash, power loss included, could have lost
them: a checkout would then believe it is current with a missing or empty
file, and never repair it. Syncing every file as it was written held that,
but on macOS `FsFile.sync()` is `F_FULLFSYNC`, a full drive-cache flush: a
fresh checkout of 1,000 items took 26 s against v2's 1.1 s. Syncing a page's
files and directories together at one barrier brought that to 5.6 s, still
about 5x v2, since a 1,000-item clone has some 3,000 files and 2,000 new
directories to sync and the flushes only partly coalesce.

So the catch-up does not sync files at all. A written file can be lost only
to an OS crash or a power loss, and either one ends the boot: until then the
page cache holds what was written, whatever happens to the process. The
state records each key a catch-up wrote or removed (`unsynced_keys`) and the
boot it ran in (`unsynced_boot`, from `boot_identity.ts`). On the first
exclusive section in a
later boot, every listed file is checked against the state: a present file
must be a regular file with the live record's SHA-256, an absent one must be
gone (a directory left at a removed name is fine; the key of an unreadable
record is expected absent). If all match, they survived the reboot and are on
disk, and the list is cleared.

A file that does not match is rewritten in place (swamp-club#3617), not by a
reset. Each listed key resolves through the same path checks a catch-up uses
(`#target`); one expected absent is removed, one expected present is written
from the live record's `BlobRef`, or for inline content from the commit at
the file's ownership mark (read once per mark, its SHA-256 verified). Every
removal and write goes through the checkout-copy guard and one
`DurableWriteBatch` with sync, then one barrier, then the list is cleared, and
the catch-up goes on from the cursor. The state is reset and every commit
applied again only when that cannot be done: a listed key with no live record
(`expect: unknown`), a key `#target` refuses, inline content the commit no
longer holds, or any other error. `CheckoutCopyAtRiskError` and an abort
propagate instead. The check runs first in the exclusive section, before the
catalog generation check, so a reset that check makes cannot drop the list
unchecked. On a storage that reads sizes, a listed file that matches has its
committed chunks guarded too, so a chunk torn in the same crash is put again
from the checkout (on a bucket, which cannot tear a chunk, it is not).

The boot must be named by the kernel, never by the clock: the boot time
(now less the uptime) shifts when the clock steps within one boot, which
would look like a reboot, and the check would read the files back from the
page cache, pass, and stop watching them. So the identity is
`/proc/sys/kernel/random/boot_id` on Linux and the `kern.bootsessionuuid`
sysctl on macOS, read once per process. Where neither is available
(Windows), or it cannot be read, the catch-up syncs its files at each
page's barrier instead and lists nothing. A list left by an earlier boot is
then checked as after a reboot, and each listed file that matches is synced
with its directory before the list is cleared: whether the boot ended is
unknown, so a match read from the page cache is made durable rather than
trusted (swamp-club#4512). Until then every commit was applied again, synced,
which on a member with a long history rewrote gigabytes. A write-back error
from before that sync is not reported to it, the gap described below.

The released binary is compiled with granular `--allow-*` flags, and Deno
refuses any read under `/proc` without `--allow-all`, however narrow the read
grant. Until swamp-club#3418 the Linux binary therefore named no boot and
synced every file, about 5,000 fsyncs for a 1,000-item first clone, while
tests and source runs under `-A` read the id fine. When Deno refuses the read,
the id is now read by running `/bin/cat` (or `/usr/bin/cat`), as macOS runs
`sysctl`, with a 2 s timeout; only a UUID is accepted, and any failure names
no boot, so the catch-up syncs as before. A named boot is read once per
process; a failed read (a spawn refused with EMFILE, or `cat` slower than 2 s
on a busy disk) is tried again at most once a minute, so one bad moment does
not make a whole command sync. Windows and other systems are not retried.
`integration/datastore_v3_boot_identity_grant_test.ts` reads it on Linux
under the grant `scripts/compile.ts` names, so a change to that grant is
tested too.

The cost moves to the first open after a reboot: it hashes every file
written since the list was last cleared, holding the read model's lock. A
running serve therefore syncs the listed files and clears them
(`syncUnsyncedFiles`), at its start and every hour. A team follower does so too
(`V3MaintenanceTimer.startFollowing`, swamp-club#6449), since it writes as many
files as its leader and a pod that moves to another node has another boot id. It
works in batches of 10 rather than 500: a batch holds the lock the leader's
commits are applied under, and 500 files on a slow disk can hold it as long as a
read waits for the feed. Files written in the last hour are still hashed. A listed file the state shows present with no
live record for its owner cannot be checked, so it resets the state; it is
logged as such. A key the writer had already overwritten is written twice,
still cheaper than a reset.

What this does not cover: anything that loses page-cache writes without
ending the boot. A disk detached mid-write, a write-back I/O error (which,
with no fsync, nobody sees), a filesystem forced to shut down and remounted,
an NFS server that loses its cache, or a VM restored from a snapshot can all
lose unsynced files while the boot id stays the same, and the read model
will not notice. The check runs at the start of an
exclusive section, so an index read (`liveRecords`, `chunksInUse`) before
the first catch-up of a new boot is not covered by it. Serve's
`syncUnsyncedFiles` opens such a section too, so its reboot check runs
without the `anotherProcessWritesCheckout` gate a catch-up has; the window is
narrow: a leader holds the writer lock then, a follower's boot catch-up has
already run the check, and it runs once per boot. A commit whose apply
fails is not recorded, so the files it wrote before failing are not listed:
until its retry rewrites them, a reboot can leave one torn. `commits.db` keeps
`synchronous=FULL` and stays the source of truth. On macOS that is a plain
`fsync`, not `F_FULLFSYNC`: `node:sqlite` runs with `PRAGMA fullfsync=0` and
`checkpoint_fullfsync=0`, and swamp sets neither (swamp-club#3617 checked
this; changing it is out of scope). The compacted-base load
and recovery's sweep still sync their files at a barrier
(`DurableWriteBatch`): they are rare. They keep `F_FULLFSYNC`; only the chunk
storage uses `F_BARRIERFSYNC` (swamp-club#3737).

**Keys two partitions write (swamp-club#3256).** A same-key definition
rename (two names that are not filename-safe, both stored at the
definition's uuid path) puts the new name's record at a key the old name's
partition then tombstones. `catchUpPartition` applies one partition's
commits ahead of the change feed, so a later `catchUp` can apply the old
name's earlier put after the new name's, and the tombstone after both. The
file must follow the feed, not the order commits are applied in.

`readPartition` returns each commit with its feed position, as
`changesSince` does. The state (schema 2, `materialised_keys`) records, for
each file, the partition whose put it shows (the owner), that put's
position (the mark), and whether it is present:

- a put writes the file only when the key has no ownership or its position
  is greater than the mark, then becomes the owner;
- a tombstone removes the file only while it is present and owned by the
  tombstoning partition, and keeps the mark, so an older put of another
  partition cannot bring it back. A key with no ownership is removed as
  before (no put of it was applied, or it is a name directory).

The result is that of applying the feed in order: a file holds its latest
put in feed order, unless a later tombstone from that put's own partition
removed it. A key only one partition writes behaves exactly as before, as
its positions grow and it has one owner. The decision reads the ownership
from before the commit, and the state is replaced only after every file, so
a retry after a crash decides the same way. Schema 2's migration clears the
catalog generation, so a state built under schema 1, whose files have no
ownership, is reset and replayed. A path conflict still depends on what is
on disk, so it is not independent of order across partitions; config keys
cannot form one. `integration/datastore_v3_read_model_shared_key_test.ts`
checks that random mixes of store and partition catch-ups end in the state
in-order replay gives, and in the state the rule above describes.

The live-record index stays per partition, so it can hold a record whose
file another partition owns, or an orphan: a same-key rename whose second
commit never landed leaves the old name's record live, while the file holds
the new name's bytes. Deleting the new name removes the file regardless.
The orphan stays live until someone tombstones it by hand. Chunk GC is
unaffected: definition records are small and inline.

**The key guard.** Serve does not yet bind a record key to its aggregate's
paths ("Authorisation requirements" above), and in team mode other
principals write commits. The read model therefore writes or removes a key
only when its first segment is a datastore-synced subdirectory
(`DEFAULT_DATASTORE_SUBDIRS` without `ALWAYS_LOCAL_SUBDIRS`), it names no
catalog database (`_catalog*.db` and its side files), and it does not land in
the state directory (`record_path_guard.ts`). That check is lexical, so
after `assertSafePath` the read model also refuses a key whose resolved path
lands in the state directory: a symlink already in the cache could lead
there. On a Windows host it also refuses a key with a segment Windows
cannot store as a file (a character `< > : " | ? *` or a control character,
or a bare reserved device name such as `NUL`; `nul.json` is left to Windows), since another member can commit
one and the write would fail every catch-up (`unstorableKeyReason`); the
log line names which rule applied, and `data get` explains the absence. A
refused key is logged and not materialised, but it is still indexed, so the
index stays exact for chunk GC.

**What is never projected** (swamp-club#3691). Every checkout materialises
every namespace, and other checkouts (or an older swamp on the same
datastore) can commit what this one would refuse, so the read model checks
each key against the checkout it projects into (`ReadModelCheckout`: its
namespace and its `datastoreKeyFilter`, passed by `openV3Datastore`).
`unprojectedReason` leaves a key alone when:

- **`reserved`**: its namespace is a reserved name
  (`isUnprojectedNamespace`), whose cache root `.swamp/<name>/` is a
  directory swamp keeps its own files in. Warned once per namespace.
- **`local`**: it is a key of the solo namespace, or of the checkout's own
  namespace, that the checkout's `directories` or `exclude` leave out. The
  solo cache root is `.swamp/`, so such a key's path is the checkout's local
  tier, which another checkout with more directories commits to. Two
  checkouts of one namespace with different directories also stamp their
  catalog rows with the same identity. Logged at debug level only, since it
  is expected on every such commit.

The check sits at the top of `#target`, so all four callers skip the key
(`#checkUnsyncedAfterReboot`, `#materialise`, `#loadFiles`,
`#retryUnreadableRecords`), and it follows the refused-key path: no file
written or removed, no file ownership, not in the touched or unsynced keys,
while the record stays in the records index and the cursor and applied seq
move past it, so history, chunk GC and compaction inputs stay whole. A
listed unsynced key that is now unprojected is skipped after a reboot rather
than triggering a reset, and an unreadable record of one is dropped. Catalog
actions of every kind (upsert, remove-name, remove-version, forward,
end-forward) for such a key are dropped by `ProjectedCatalog`
(`v3_catalog.ts`), a wrapper around the read model's catalog that maps each
action to its row's record key (`catalogRowRecordKey`; a name-wide action
maps to the name's latest marker), so one place covers both applied commits
and the compacted base. Another checkout's commit can then neither add,
change nor remove a file or row this checkout keeps for itself.

So in a checkout whose directories leave out a subdirectory, the solo
namespace's and its own namespace's records in that subdirectory are
invisible there by design, and a reserved namespace's records are invisible
in every checkout. Catalog rows of a reserved namespace written before this
fix stay, but read as empty: the v3 foreign-content fetcher ("v3 opt-in")
refuses a reserved namespace.

**The checkout filter is fixed** (swamp-club#3691). Which keys are `local`
depends on the checkout's `directories` and `exclude`, and a rebuild under a
new filter would lose the checkout's file ownership and local-tier rows, so
there is no re-projection. Read-model state schema 6 adds a single-row
`checkout_filter` table holding the filter inputs the projection was built
with: the configured directories, sorted and deduplicated (`null` for the
default set, so a swamp that changes the default does not refuse its own
checkouts), and the exclude patterns, as JSON. The exclude patterns are
read as the matcher reads them (trimmed, blank and comment lines dropped).
Without a `!` pattern every match excludes, so they are deduplicated and
sorted and a reordering opens; with one, the last match wins, so they keep
their order and a reordering is refused. It is its own table,
not `meta`, so a reset never clears it, and an older swamp refuses the newer
state with its upgrade message rather than dropping it.
`openV3Datastore`, the one production opener every v3 path uses, checks it
first (`assertCheckoutFilterUnchanged`), before the read model opens, catches
up, loads or recovers a writer. Inputs that differ throw
`V3CheckoutFilterChangedError` (`datastore_v3_directories_changed`): changing
directories on an existing v3 checkout is not supported yet. The filter
lives in the committed `.swamp.yaml`, so one edit refuses every existing
checkout of the repository on its next command, solo checkouts included.
The message says so, and offers first to restore the previous directories
and exclude patterns, then a fresh checkout, naming the local-only files
(the subdirectories this checkout keeps local, and anything its exclude
patterns keep out) that a fresh checkout will not have, since they were
never committed, so they can be copied out first. Nothing is changed. A state with no row (a projection from
before the fix) is stamped with the current inputs. The check reads the
stamp first and writes only when there is none (swamp-club#5317): a stamp is
never rewritten, and another command's read-model catch-up holds the state's
write lock for a whole page, so a write at every open waited behind it and
failed past SQLite's busy timeout as `datastore_v3_database_busy`. `doctor datastores`
reports the refusal as a failing `v3_directories` check
(`v3CheckoutFilterRefusal`, which reads the state read-only and stamps
nothing) and skips the checks that would open the checkout.

**Materialised subdirectories stay in their cache root** (swamp-club#3691).
A first-level materialised subdirectory such as `.swamp/data` that is a
symlink or a Windows junction to somewhere outside `.swamp` would fail every
catch-up of a commit under it with a `PathTraversalError`, while the writer
went on committing what the read model cannot apply.
`assertV3CacheSubdirsContained` (`cache_root_containment.ts`) checks, by real
path rather than `lstat`, that each such subdirectory resolves inside its
cache root: every one under the checkout's own namespace's root, and those
the checkout's `directories` admit under the solo root. A link that stays
inside is allowed; a dangling one is refused. v3 filesystem setup refuses
before it starts, and a v3 context or `holdV3Writer` refuses to open before
recovery and catch-up, each with a message saying to replace the link with
a real directory (code `datastore_v3_cache_root_escape`). An escape deeper in the cache still fails catch-up with
`PathTraversalError`, a deliberate, tested behaviour.

**Departures from swamp-club#3691's proposals.**

- The local tier is protected by filtering (the issue's option 2), not by
  refusing a namespaced checkout beside a solo one, or checkouts with
  different directories: no valid setup is refused.
- `migrateFromSymlinks`, bundle eviction and the solo recovery sweep are
  unchanged rather than taught to skip namespace cache roots. With the
  read-model guard no reserved namespace's cache root is ever written, so
  they cannot meet its records; a sweep skip would also have disabled the
  solo namespace's own recovery.
- Reserved names come from a domain list guarded by a rules test, not
  derived from `SWAMP_SUBDIRS` (layering, see "Reserved namespace names").
- `hydrateForeignRecord` keeps its early return for a record whose
  attributes are already filled: `fromRow` no longer fills a foreign row from
  the reader's own path, so filled attributes are the right ones.
- Changing directories on a v3 checkout is refused, not re-projected.

**Path conflicts.** A file and a directory claiming one path (a put of
`data/x` where `data/x/y` exists, or of `data/x/y` where `data/x` is a
file) can never succeed, and in team mode another principal could cause one.
Retrying would block every later commit, and with them chunk GC, so a put
that conflicts is logged and skipped like a refused key, and stays indexed. A
tombstone under a file has nothing to remove.

**Spellings that alias** (swamp-club#3939). On a case- or
normalisation-insensitive filesystem (APFS, NTFS), a key nothing owns can
reach another key's file: `VPC/1/raw` reaches `vpc/1/raw`. The read model
neither removes nor writes through such a key. For a put or tombstone of a
key with no file of its own on disk (no put of it owned one, or its own
tombstone removed it) whose path nonetheless reaches a file, it reads the
spelling that file has on disk. Every key that folds to that spelling
(case-folded and composed, NFC) reaches the same file, whichever spelling
created it, so the file is another key's when such a key, other than this
one, has a present file or the same commit already decided one. The change
is then logged and skipped, and stays indexed (`aliased_skipped` in the
catch-up span). The present keys are looked up by folded spelling in the
read model state, through an index built on first use and kept in step as
commits are applied. A key reached through another spelling of a directory
only, such as `vpc/2` under `VPC/`, names no other key's file and is written,
so a recovery replay gives it back its ownership. This holds for every
checkout, solo ones included, since the same replay runs everywhere.

The check costs nothing where nothing folds. The read model probes its state
directory once, inside its exclusive section (`spelling_folding.ts`), and
each cache root on the same device takes the result:

- `off`: neither an upper-case nor a decomposed spelling reaches the probe
  file. The check is skipped, so a replay on Linux is unchanged.
- `canonical`: a spelling reaches it, and `realPath` gives the name on
  disk. The spelling on disk is the file's real path below the root, which
  the key guards already resolved, so nothing is listed.
- `list`: a spelling reaches it but `realPath` echoes the spelling given (as
  on HFS+, which stores names decomposed), the probe failed, or the root is
  on another device. The spelling on disk is read from the directory
  listings, each segment matched as listed or case-folded and composed. A
  directory that cannot be listed (`PermissionDenied`, such as a `chmod 300`
  directory that can be entered but not read) has its keys taken as spelt,
  with one warning per directory per read model. One that is gone by the time
  it is listed (`NotFound`) is taken the same way: nothing can alias a name
  under it. Neither stops a catch-up (swamp-club#4277).

The fold only finds candidates: the keys other than this one whose spelling
folds to the file's, present or decided in the same commit. The filesystem
decides. The file is another key's only when one candidate's path reaches the
same file, with the same device and inode (the volume's file index on
Windows). That matters in `list` mode, which cannot tell whether the root
folds. A case-sensitive root on another device keeps `vpc/1/raw` and
`VPC/1/raw` as two files, and is not reported as an alias (swamp-club#4277).

Two differences from the filesystem's own comparison are accepted.
`foldSpelling` lower-cases rather than applying Unicode case folding, so it
keeps apart a few spellings APFS and NTFS join: `σ` and final `ς`, `ſ` and
`s`, `ß` and `ss` on APFS. That never overwrites another key's file. In
`canonical` mode the spelling on disk is the one that created the file, which
folds to its own key. In `list` mode a segment the fold matches to no listed
name makes the guard skip the key as aliased, which leaves its file unwritten.
Tests pin both for `σ`/`ς` and `ſ`/`s`. A symlinked directory is read as its
target in `canonical` mode and as the link's name in `list` mode. Both modes
reach the same verdict for a link inside the root (pinned by a test in all
three modes), and a link whose target leaves the root is refused as path
traversal before this check runs. swamp creates no symlinks in a cache root.

Listings are cached for one apply page and dropped whenever a write adds a
name, so a replay over files already on disk lists each directory once at
most. Two limits remain. A compacted base load writes keys that own their
files, so it is not checked, and two owned keys that differ only in case
inside one base still share a file on such a filesystem. Case folding set per
directory below a cache root (ext4's `chattr +F`, NTFS's `fsutil file
setCaseSensitiveInfo`) is not detected: the probe of the state directory
answers for the whole device.

**Failures.** Any other failure throws `ReadModelApplyError`, naming the
namespace, partition and seq, and leaves the cursor before the commit, so the
next catch-up tries it again. Causes are a `BlobRef` with a `legacyKey` (no
migration writes those yet), a write error, and a missing or damaged chunk in
a commit at or below the compaction point (below). An
abort stops between commits or during a chunk read, and leaves no partial
file. Waiting for another process to release `read_model.lock` is not
abortable: the OS lock has no abort hook.

**The checkout-copy guard** (swamp-club#3617). A checkout file can hold the
only good copy of a committed chunk the datastore lost or tore in a crash, and
a replay over it (a reset, a recovery, the reboot check) would destroy it.
So before the read model overwrites or removes a file, `#guardExisting` runs,
from `#writeContent` and `#removeRecord`, every overwrite and removal path:

- It looks only at a regular file over `MAX_INLINE_BYTES` (8 KiB; smaller
  content is inline in its commit) that this exclusive section has not
  written or guarded already. The file is streamed once and cut as the chunk
  store cuts content (`refOf`). A file that already holds the content about
  to be written is left in place and the write skipped.
- **Files it wrote are not read again.** After each write of a blob over
  `MAX_INLINE_BYTES` the read model records, in `written_files`, the blob and
  the file's inode, device, size, and modification and change times, from the
  temp file's own stat before the rename, checked against a stat of the path
  after it, so a file another process renamed in between is never taken for
  its own. A later guard outside a replay whose stat of the file still shows
  all of them uses the blob's parts instead of reading the file, unless the
  write about to happen is of that same blob: whether a file already holds
  the content is only decided by reading it. Any write, truncation,
  replacement or `utime` changes the stat, so a file another process changed
  is read as before. A reset clears the table, a removal forgets its row, and
  a platform without inode numbers records nothing. Nor does Windows, where
  Deno reports an NTFS file id only as a number that loses its low bits past
  2^53 (and SQLite cannot read such a number back): there the guard neither
  records nor looks up a written file, so a row an older release wrote is
  never read (swamp-club#3788).
- **At-risk parts** are the file's parts the storage does not hold: absent,
  or at the wrong size on a storage that reads sizes. In a replay (a section
  that began with a reset, or a recovery) on such a storage, parts held at the
  right size are read and hashed too (`verifyParts`), so same-size damage is
  found there; in an ordinary catch-up it is not, and only serve's GC verify
  finds it.
- Only parts a stored commit, the compacted base or a pending outbox entry
  names count: `V3Datastore` supplies the outbox's references united with
  `commitStore.referencedChunks(ns, hashes, NOT_RELEASED)`, the outbox asked
  first: a writer prepares in the outbox, appends to commits.db, then settles
  the entry, so asking commits.db first could miss a commit that lands
  between the two lookups. `NOT_RELEASED`
  is the maximum date, so released chunks never count, and a lagging checkout
  uploads nothing compaction released.
- They are put again from the file (`putParts`, no dedupe), then given the
  chunk directory barrier.
- On a storage that cannot read sizes (a bucket, whose puts cannot tear a
  chunk) the guard runs only for removals (the reboot check's included, through
  `#removeRecord`) and in replays, using one batched `has` per file; the reboot
  check's rewrites and the files it finds matching are not guarded there, so an
  ordinary catch-up makes no extra requests per file. The trade-off: a chunk lost from a bucket by
  external damage is not protected when a normal catch-up overwrites the file.
  A file the guard skipped so is not marked guarded, so a later removal of it
  in the same section still reads it. And when a write's chunks then cannot
  be read (`ChunkMissingError`, `ChunkIntegrityError`), the failed write left
  the file as it was, and the guard reads it then: a file that holds the
  content about to be written is the only copy of a chunk the storage lost,
  so it stays, and the record is not unreadable.
- A file left in place because it already holds the content is synced, and
  its directory with it, when the section's batch syncs: when the boot cannot
  be named ("Durability across reboots"), no reboot check will cover it.

**At-risk copies.** When the storage refuses a put (not an abort), the file
is moved aside rather than failing the section: renamed into
`_read_model_v3/at-risk/<storage namespace>/<sha256>` (the whole file's
SHA-256; a copy already recorded at that name only removes the file, once
its size and SHA-256 show the same bytes: a copy made by hard link, below,
shares its inode with a checkout file, so an edit there in place changes
it while it still bears the old name), the
at-risk and source directories synced, and an `at_risk_copies` row recorded,
keyed by (namespace, sha256). The overwrite or removal then goes on. Across
devices (`EXDEV`) the file is copied through a synced temp file and removed,
while all copies so far stay within 1 GiB (`DEFAULT_AT_RISK_COPY_BYTES`).
Copies made by rename on the same device are not capped: they take no new
space, and their count is bounded by the distinct content refused, one copy
per (namespace, sha256).
Only when the file can be neither moved nor copied, or the cap would be
passed, does the section throw `CheckoutCopyAtRiskError`, naming the file,
the cause and the way out; nothing was overwritten. A warning is logged once
per process.

A file that already holds the content about to be written is not moved: no
write will overwrite it, and the record stays readable. When the storage
refuses its chunks, the file stays in place and a copy goes aside instead,
at the same `at-risk/<storage namespace>/<sha256>` name (one already there
is kept only when its SHA-256 matches): a hard link, which
takes no space (a put refused for want of space is the likely case), synced
since the checkout's bytes may never have been; where the link fails
(across devices), a durable copy, within the same cap. The copy's directory,
`at-risk/` and the state directory are synced and an `at_risk_copies` row
recorded, so the retry below stores the chunks once the storage takes them.
A copy that cannot be made is only logged: the file stays, and the next
guard of it tries again.

At the start of every applying section, up to 8 rows, least
recently tried first and each at most hourly, are retried: a copy whose
referenced parts are stored, or no longer referenced, is deleted unread. On a
storage that reads sizes, the referenced parts held at the right size are read
and hashed too (`verifyParts`), so a copy moved aside for same-size damage is
kept until the damaged parts are stored again from it;
otherwise the copy's SHA-256 is checked against its name, its parts are put
from it, then it and its row are deleted. A copy whose hash no longer matches
its name (a hard link whose checkout file was edited in place) cannot store
the content it is named for: it and its row are deleted with a warning. A
copy gone (deleted by hand) deletes its row. Copies a crash left without a
row are adopted first, and the `.<uuid>.tmp` files a crash mid-copy left
there are removed once an hour old (`AT_RISK_TEMP_GRACE_MS`), unless this
process is still writing them. Once a put is refused as unauthorised, no copy is
tried again in that process. Unauthorised is read from the error's
structure, through up to four `cause`s: Deno's `PermissionDenied`, an HTTP
status of 401 or 403 (`status`, `statusCode`, `httpStatusCode`,
`$metadata.httpStatusCode`, `response.status`, a numeric `code`), or an
access-denied code or name such as S3's `AccessDenied`. A message alone
counts only when it names both the status and the refusal, so a 403 that is
merely part of a key or a size does not. A reset keeps the rows: they are
files, not a cache of the commits. A read-only member's copies stay until a
command with put rights runs, or the user deletes the directory, as doctor
advises.

**Unreadable records** (swamp-club#3617). A put whose chunks cannot be read
(`ChunkMissingError`, `ChunkIntegrityError`) no longer wedges the catch-up:
the key's old file is removed (through the guard), its ownership still
advances, later commits apply, and an `unreadable_records` row is written in
the commit's savepoint with the first bad chunk, the reason (`missing`, which
includes torn, or `damaged`) and the chunk's size and mtime at the time. A
`ChunkIntegrityError` that names its chunk gives the chunk at once, with no
part read again: `missing` when the storage counts it missing (absent, or at
the wrong size), else `damaged`. A row
is forgotten only when a later commit decides to write or remove that key; a
reset clears them all. A warning, with advice by record kind
(`unreadableRecordAdvice`), is logged once per process per key. At the end of
each catch-up up to 32 rows, least recently tried first, are tried again:
on a storage that reads sizes only once the chunk's size or mtime changed,
elsewhere hourly; and only while the key's ownership still shows the row's
put. A write that succeeds deletes the row and lists the key unsynced, in
one transaction. A retry that fails records the chunk that failed this time,
with its reason, size and mtime now, so the next retry waits on the chunk
that is failing, not on one that came back; a failure that names no chunk
keeps the row as it was. A `ChunkIntegrityError` whose parts all verify (no part
missing or damaged, so the row names no chunk) has nothing to watch: it is
retried hourly for as long as the row lives, until a later commit decides the
key or a reset clears it, each retry reading the whole content. Two
exceptions:

- A commit at or below the compaction point (`CommitStore.compactionPoint()`)
  rethrows as before, so the catch-up loads the newer compacted base rather
  than skipping a commit that is gone.
- The compacted-base load never rethrows: no commit is left to retry from.
  Its unreadable records take the `load_files` mark as their position and are
  written in the `finishLoad` transaction.

**Loud reads.** A record whose file is absent must not read as absent. The
`UnreadableContentLookup` port (`datastore_sync_service.ts`, beside
`HydrateFileHook`) takes the content path a repository read and returns the
`UserError` to throw, or undefined. On v3 it is
`unreadableContentLookup` (`unreadable_content_lookup.ts`) over the read
model, which builds `UnreadableRecordError` (code
`datastore_v3_record_unreadable`) naming the chunk and the advice. The
unified data repository consults it only in the not-found branches of
`getContent` and `getContentStream`. It travels on `RepositoryFactoryConfig`
and `RepositoryContext` (`unreadableContent`) wherever `hydrateFile` goes:
`v3RepositoryFactoryConfig`, the execution service, workflow run, resume,
evaluate and history, serve's deps and workflow handlers, and the behavior output data, logs,
evaluate and validate factories. `hydrateFile` stays undefined on v3, except
on a serve-mode checkout that owes model files (Team mode: lazy model files),
where it is an owed-only hook.

A lookup that fails throws a `UserError` naming the path; it no longer warns
and reads as absent, since it runs only after a read found no file, and a
record it could not check reading as absent is the silent "no data" it exists
to end. A closed read model (a command shutting down) still reads as absent.

The port also has an optional `under(absDir)`: the unreadable records under a
directory (`UnreadableContentEntry`: the path spelled under the directory the
caller gave, the error a read of it throws, and the advice), for a read that
cannot name the file it wants and for listings. On v3 it is backed by
`SqliteReadModel.unreadableRecordsUnder(namespace, keyPrefix)`, one range
scan of the `unreadable_records` primary key (empty once the read model is
closed), with each directory mapped as a path is (solo and namespaced, with
the symlink fallback). `unreadable_records.ts` holds the repositories' side:
`unreadableRecordsUnder`, `warnUnreadableLeftOut` and `mayBeUnreadableError`.

**Single-record reads that fail loudly** (`datastore_v3_record_unreadable`)
instead of finding nothing:

- Workflow runs: `YamlWorkflowRunRepository.findById`, and `findGlobalById`
  when no workflow directory has the run's file, through one prefix query
  over `workflow-runs/` (so a workflow whose every run is unreadable, and
  which has no directory, is found too).
- Auto-definitions (`YamlDefinitionRepository`): `findByName`'s secondary
  path after every other search misses; `findByNameGlobal` through one prefix
  query over the auto-definitions directory, which also finds a type that is
  neither registered nor has a directory; `findById` and `findByIdGlobal` of
  an auto-definition stored under `<id>.yaml`.
- Evaluated definitions: `findByNameWithProvenance` and `findByName` (the
  name path), `findById` (the legacy UUID path), and `findByNameGlobal`.
- Evaluated workflows: `YamlEvaluatedWorkflowRepository`'s
  `findByNameWithProvenance`, the `--last-evaluated` cache, wired in
  `WorkflowExecutionService`.
- Outputs: `findLatestByDefinition` fails with the record's error when an
  unreadable output of the definition started after the latest readable one
  (an output's file name carries its definition and start), and answers with
  the readable one when the unreadable ones are older. `findById(type, method,
  id)`: an output id is not in its file name, and the read model keeps an
  unreadable record's key and chunk, not its id, so the lookup cannot tell an
  unreadable output's id from a mistyped one. A miss where the method has
  unreadable outputs fails with `mayBeUnreadableError`: the id was not found,
  and these unreadable records may be it, with code `not_found`, not
  `datastore_v3_record_unreadable`, since a mistyped id is no read of them. A
  miss with none is still null.
- Definitions by id and by name throw a record's error only when the record
  is the one asked for: its file name is `<id>.yaml` or `<name>.yaml`. Any
  other miss is null; a by-id miss of an auto-definition only warns naming
  the unreadable ones it cannot tell from its id, so a mistyped id or name
  never fails naming other records.

They are wired through `createRepositoryContext` (its output repository
included), so the CLI, serve and libswamp code using `repoContext.*` get
them; `createWorkflowHistoryGetDeps`, `createDataGetDeps` and
`createDataListDeps` pass the lookup to the run and auto-definition
repositories they build, and `createModelOutputGetDeps`,
`createModelMethodHistoryLogsDeps`, `createModelOutputDataDeps`,
`createModelOutputLogsDeps` and `createWorkflowHistoryLogsDeps` to theirs,
when their caller passes it. Three callers build `createModelOutputGetDeps`
from the repository directory alone, and so stay quiet about an unreadable
record: `model output search`'s preview and its selected output, and
`model method history search`'s selected output (pinned in
`PINNED_WITHOUT_DEFINITION_REPO`,
`integration/model_output_deps_wiring_rules_test.ts`).

**Listings keep their results**, so their output and `--json` shape are
unchanged, and `warnUnreadableLeftOut` logs one warning per listing naming
the unreadable records under the listed directory and the way out; a record
is named once per process, so serve's repeated sweeps do not repeat it. A
query that fails is a warning too, since the readable records listed are
still right. Runs: `findAllByWorkflowId`, `findAllSummariesByWorkflowId`,
`findLatestByWorkflowId` (a run id is random, so it answers with the latest
readable run), `findAllGlobal`, `findAllGlobalSince`, `findGlobalByStatus`,
`findAllSummariesFromIndex`, `findSummariesByStatus`, `runIndexSnapshot`.
Outputs: `findAll`, `findByDefinition` (only that definition's records),
`findAllGlobal` (so `model output get <id>` by id prints not-found plus the
warning), `findAllGlobalSince` (only records whose file-name start is in the
window, or that name none). Definitions: `findAllIncludingAutoGlobal`, a
`findByIdGlobal` miss, and serve's definition index whenever a request lists an
auto-definitions directory again (`DefinitionIdIndex`, swamp-club#3968).
Evaluated definitions: `findAll`, `findAllGlobal`.
Serve's loops over `findAllForType` that read each record with
`getContent` leave a record whose content is unreadable out with a warning
naming it, as `readStoredGrants` does, so one torn bookkeeping record never
stops the rest: `loadAttrsForType` (the boot sweep of leases, pending
dispatches and workers), `WorkerGateway`'s token scan (every enrollment), and
the `access.grant.list` and `access.group.list` handlers. A read of one named
record stays loud.

**Deliberately not loud:**

- `WorkflowExecutionService` builds its own evaluated-definition, output and
  auto-definition repositories without the lookup. The evaluated definition
  there is a cache: when it is absent the run evaluates afresh and saves it,
  which writes the record again and heals it; a loud read would turn that
  into a failed run. `--last-evaluated` in `model method run` reads through
  `repoContext.evaluatedDefinitionRepo`, which is loud.
- GC, prune and delete (`libswamp/data/gc.ts`, `prune.ts`, `run_gc.ts`,
  `workflows/delete.ts`, `models/delete.ts`), and `listRunIds`,
  `listRunIdsForWorkflow` and `listWorkflowIds`, which only they use: they
  are how an unreadable record is removed, so failing on it would block the
  removal.
- `DataQueryService.querySync` and `getContentSync`: the sync API cannot
  await the lookup. The only production `querySync` caller, `model_resolver`
  `listVersions`, reads versions and records, never content; every
  production `getContentSync` read of datastore content runs after the async
  `ensureContentLocal` or `ensureRowContent`, which is loud. A loud
  `querySync` over attributes would need a synchronous lookup.
- libswamp's fallback data repositories (`data/get.ts`, `list.ts`,
  `versions.ts`, `rename.ts` with none injected): every CLI and serve caller
  injects `repoContext.unifiedDataRepo`, which carries the lookup. The
  repo-local `YamlDefinitionRepository` of `versions.ts` and `rename.ts` is
  pinned in `datastore_sync_rules_test.ts`
  (`PINNED_REPO_LOCAL_AUTO_DEFINITION_READERS`); the CLI and serve callers of
  both inject `repoContext.definitionRepo` instead, pinned in
  `model_output_deps_wiring_rules_test.ts`. `reports/search.ts` reads
  only data metadata and `models/`, never datastore content.
- Run snapshots (`YamlEvaluatedWorkflowRepository.findByRunId`, read by
  approve, reject, cancel, resume, approvals and the nested cascades): every
  reader settles against the workflow definition when the snapshot cannot
  be read, so a loud read would change only the log line.
- `YamlOutputRepository.findByIds`: the orphaned-run reaper and `model
  cancel` read it as evidence, where a missing record means none; failing
  them would stop the reaping and cancelling that clear the runs.
- Primary definitions (`models/`) are repo-local, never datastore records,
  so `YamlDefinitionRepository.findAll` and `findAllGlobal` need no warning.
- An auto-definition stored under its name, looked up by id (`findById(type,
  id)`), reads as not found: the id is not in its file name, and callers such
  as `getModelName` probe every type by id, so failing on any unreadable
  auto-definition of a type would break lookups of other types' definitions.
  `findByIdGlobal` warns instead.

**Reading the index.** `liveRecords` and `chunksInUse` reject with
`ReadModelIncompleteError` until a `catchUp` has reached the end of the
change feed since the state was built or last reset. Until then the index can
hold only part of the live records: after a reset, `catchUpPartition` fills
one partition, and a replay cut short by an error or an abort fills the
first commits. Chunk GC must never take such a partial set for the chunks to
keep. Once complete, the index stays complete up to the cursor. The
completeness check and the index read share one SQLite snapshot, so a reset
another process commits in between cannot hand back a partial index.

**Files this process wrote stay put (swamp-club#6365).** On a commit log this
process writes itself, its repositories wrote a commit's files before the commit
was sent, and may have written newer ones since. Serve catches up rarely: after
a retention batch, a member's commit or before a compaction. Replaying its own
commits then would step each file, `latest` markers first among them, back
through every version. So a unit's tracker notes each txnId as it is sent
(`sending`), and a catch-up, of the feed or of one partition, applies such a
commit to the state and the catalog and leaves its files alone (`ownFiles`).
The keys are still listed as unsynced, so the reboot check covers them.

It writes them as before wherever a file may not hold what this process wrote:

- a put whose path holds nothing, so a missing file is put back;
- a path a catch-up wrote or removed, for another writer's commit or a missing
  file;
- every path, after a reset, while the index is incomplete, once a compacted
  base was loaded, after a recovery began, or past 50,000 such paths;
- a commit whose unit then dropped work, which may lie over it;
- a commit no unit of this process made: a member's forwarded one, which carries
  serve's own writer, one landed for a dead writer or from the outbox;
- past the newest 10,000 unapplied commits, which bounds the set.

A unit writes its files before its commit is in the feed, so the feed's end
alone does not end the first two: they last until a catch-up ends with no unit
open and every commit this process sent applied (`settled`).

Another writer's commit between two of this process's own on one key still puts
that key back until the next own commit is applied, and the end state is the
last commit's. Two units of this process that write one key in one order and
commit in the other leave the file as last written; behavior locks and the
version a config edit expects rule that out.

A serve's compaction (`V3MaintenanceTimer`) catches the read model up first when
a fold would pass its cursor, and never folds past it, so a running serve loads
no base over newer files. A command's compaction does neither.

**Rebuilds.** The state records the catalog's generation, and the read model
marks the catalog populated (`CatalogStore.markPopulated`) when it takes it
over. It resets its state and replays every commit when the generation
differs (a schema change rebuilds the file empty, and `invalidate()` advances
it) or the catalog is not marked populated. The second check catches a
`_catalog_v3.db` that was deleted and created afresh: a new file always
starts at generation 1, the same as the one the state may have recorded.

The read model's own resets never trip the warning below: a recovery records
the generation it clears, and a restore that moved the commits under the read
model (`V3Datastore.replayEveryCommit`) marks a replay pending in the state
before it awaits anything, since the restore does not run again once its copy
state is written; the next lock section then resets and replays. It reads what
the state shows first (present files with their content hashes, live data
versions), and once the replay is complete removes what it no longer shows:
the files and catalog versions of commits the restore dropped. This runs
without the writer lease, so a file is removed only while it still holds the
content the read model wrote; another writer's file at that path is left. Any other
reset the check makes against a recorded generation was caused from outside
the read model. It still replays, since an invalidate cannot be told from a
rebuild that deleted rows, but it logs a warning and marks the catch-up span
`swamp.datastore.v3.readmodel.outside_reset`. On v3 the only expected cause is
a catalog schema upgrade, once; any other means a defect has just cost a full
replay (swamp-club#4387).

A reset keeps **removal candidates** (swamp-club#3617): every key the state
shows present is copied into `load_touched_keys`, and so are the unsynced
keys when their list was written in another boot or the current one cannot
be named (within one boot the list names this boot's removals, which stay
done). A compacted-base load that follows removes the candidates the base does
not show, so a removal a crash undid is redone even when the commit that made
it was compacted away. A catch-up that reaches the end of the feed forgets
them (`markComplete`); with no compacted history the replay applies the
tombstone itself. The section that began with the reset is a replay for the guard.

**Known limits.**

- On a case-insensitive filesystem (macOS by default, Windows), two keys that
  differ only in case are one file, and a tombstone of one removes the other's
  file while the index still lists it. v2 has the same collision for data
  names that differ in case.
- A full replay needs every commit. History compaction (swamp-club#3258)
  removes old commits, and a checkout below the compaction point loads the
  compacted base instead, replacing each data name's catalog rows rather
  than writing over them ("v3 history compaction" below).
- A crash between creating a temp file and renaming it leaves a
  `.<uuid>.tmp` file beside the target, inside a synced directory, which
  sync could push. v2's `atomicWriteFile` writes the same temp files in the
  same directories, so this is shared, not new; a sweep of orphaned temp
  files would fix both. Chunk garbage collection sweeps the filesystem
  storage's own temp files under `_blobs/`, not these.

**Wired by the opt-in** (swamp-club#3279, "v3 opt-in"):

- The cache root of namespace `ns` is `.swamp/` (solo) or `.swamp/<ns>`; the
  state directory is the checkout's `.swamp/_read_model_v3/`. A context
  catches up whenever it opens; serve once, at start-up, while it holds the
  writer lock.
- Data query reads `_catalog_v3.db`: `catalogDbPath` returns it on v3.
- A configured `directories` entry named `_read_model_v3` cannot reach the
  state directory: on v3 every datastore directory resolves in the checkout
  already, and the record key guard refuses any key under it.
- A checkout applies every namespace in `commits.db`, each under its own cache
  root, except what "What is never projected" leaves out; its resolver and
  catalog queries read its own namespace, and another namespace's content is
  read from that namespace's cache root ("Reading another namespace" under
  "v3 opt-in").

### v3 chunk garbage collection (datastore rework Phase 3)

swamp-club#3249 reclaims chunks that no commit names: those an abandoned unit,
a refused or failed commit, or a crash between storing chunks and committing
left behind. It also finds damaged chunks and removes the filesystem storage's
orphaned temp files. `swamp datastore gc` and serve's maintenance sweep run it
on a v3 datastore (swamp-club#3279, "v3 opt-in"); until then
`integration/datastore_v3_rules_test.ts` (rule 8) pinned it dormant. On a
replicated copy it runs only once no lineage but the copy's current one can be
restored (swamp-club#3491; "Garbage collection" under Phase 4D2 in
`datastore-litestream.md`).

**Ubiquitous language.**

- **Referenced chunk**: a chunk some stored commit names. A put's `BlobRef`
  names its `sha256` when it has no `parts`, otherwise each part
  (`Commit.chunkRefs`). A `legacyKey` ref is indexed by the same rule, which can
  only keep a chunk, never lose one.
- **Grace period**: how long an unreferenced chunk is kept after it was last
  stored or refreshed. 24 hours by default (`DEFAULT_CHUNK_GRACE_MS`).
- **Sweep**: one `ChunkCollector.collect` over one storage namespace.
- **Damaged chunk**: a stored chunk whose bytes do not hash to its key.

**Why the reference set is the commit log.** The read model applies each commit
in turn and reads every put's chunks as it goes, so a checkout catching up from
cursor 0 needs every chunk any commit ever named. That includes content a later
commit overwrote, and versions a delete, `data gc` or `prune` tombstoned.
Deleting such a chunk would stop a fresh catch-up at that commit with
`ChunkMissingError`. A read model's `chunksInUse` describes one checkout's
present records at its own cursor, so it cannot be the reference set.

Reclaiming superseded content (chunks only historical commits name) is history
compaction's job (swamp-club#3258, "v3 history compaction" below). After a
compaction the reference set is the surviving commits plus the compacted base,
plus chunks released within the sweep's grace period.

**The chunk index.** `commits.db` schema version 2 adds
`chunk_refs(namespace, sha256)`. Its namespace is the commit namespace (`""`
when unnamespaced). Each append writes its commit's refs in the append's own
transaction, so a refused, repeated or rolled-back append writes none. The
migration from version 1 backfills the table from the stored commits in SQL
(`json_each` over each body's ops) by the same rule. A property test checks the
index against a scan of every stored commit, built both ways.
`CommitStore.referencedChunks(namespace, hashes)` answers a batch of hashes, so a
sweep never loads a namespace's whole reference set.

**The sweep.** `ChunkCollector` (`src/domain/datastore_v3/chunk_collector.ts`)
is a domain service over the `CommitStore` and `storage/1` ports:

1. Fix `now`, and the cutoff `now - grace`.
2. When `verifyBytes` is set, verify chunks in a listing pass of their own
   (see "Damaged chunks").
3. Stream the namespace's `list` again. A chunk modified at or after the
   cutoff is kept unchecked.
4. Gather older chunks in batches of `CHUNK_COLLECTION_BATCH` (256). For each
   batch, read which are referenced. Read the rest, delete them, check their
   references again, and put back any a commit landed on (see "Races with a
   concurrent write").
   A batch runs where an overlapping writer waits (the commit section, or on
   serve the in-flight batch's promise), so it is bounded in time: its reads
   stop at half of `SWEEP_BATCH_BUDGET_MS` (1 s), as each delete costs about
   what its read did, and the candidates it did not take go to the next
   batch, which checks their references again. A writer that arrives
   mid-sweep waits for one batch at most, about a second, never for the 256
   (swamp-club#5374). Where the section is a polled lease, the sweep pauses
   past the section's longest backoff between batches, so the waiting writer
   takes it first. Each batch is a `swamp.datastore.v3.chunks.sweep_batch`
   span with its storage calls, deletions, duration and carried candidates.
5. Remove the storage's stale temp files, when it has a `TempFileSweeper`.

The report counts what was scanned, kept as referenced, deleted, restored,
kept over the read budget, kept as too new and verified. It also lists the
damaged chunks and counts the temp files removed. The
unnamespaced datastore's chunks live under `_default`. The collector maps it
with `storageNamespaceOf` and queries the index with `""`.

**Why 24 hours, and why the order matters.** A unit stores, or refreshes,
every chunk it is about to name before it commits. Writes trust `has`, and a
chunk found present is touched or put again, which moves its `lastModified`. A
chunk no commit names yet is therefore either abandoned or younger than the
unit holding it. The grace period sits far above the longest a unit lives
between storing its chunks and committing.

The cutoff is fixed before any reference is read. A commit that lands during
the sweep names chunks stored or refreshed after the cutoff, so they are never
candidates.

**Races with a concurrent write.** A writer that finds a chunk present
refreshes it (`touch`, or a put) and commits later. So a sweep can see a chunk
unreferenced and old, and a commit can land on it before the delete. The
refresh alone does not save it, because the sweep already holds the old
`lastModified`. Two halves close this without changing `storage/1`:

1. **The sweep re-checks and restores.** For each batch, the sweep reads each
   unreferenced candidate's bytes and checks their SHA-256. Then it deletes
   them and asks `referencedChunks` again for the deleted hashes. A chunk a
   commit landed on in the meantime is put back from the bytes read, and the
   report counts it as `restored`. The re-check runs for every chunk a delete
   was started for even when the sweep aborts or a delete fails part-way, with
   a signal of its own. Reads are bounded by `sweepReadBytes` (1 GiB
   by default), and at most 64 MiB of candidates is held at once. A candidate
   past the budget is kept for the next sweep, never deleted unread. A
   candidate whose bytes are damaged is deleted and reported, never put back.
2. **The writer checks after its commit lands.** In the commit-log unit
   (`appendGroup`), once an append returns `appended` or `duplicate`, the
   writer calls `has` for the chunks its commit names. It stores any missing
   ones again from the put's content source: the bytes, or the stream
   function, which can be called again. That is one `has` per stored blob, and
   nothing for inline content. A source that no longer gives the same content
   cannot repair the commit, and the unit's commit fails saying so.

Take a commit that names a chunk the sweep deletes. If it lands before the
sweep's re-check, the re-check sees the reference and puts the bytes back. If
it lands after the re-check, it landed after the delete, so the writer's
check, which runs after its commit lands, finds the chunk missing and stores
it again. Either way no stored commit is left naming a missing chunk, however
long the batch took.

One case the two halves do not cover: the writer's process dies after its
commit lands and before its check runs, while a sweep deletes one of that
commit's chunks between its reference check and the commit landing. That needs
a crash between an append returning and one `has` call, at the same time as a
sweep that holds the chunk as a candidate. The commit outbox closes it
(swamp-club#3490; **v3 commit outbox**): the sweep counts chunks an outbox
entry names as referenced, and a writer checks its chunks before appending
whenever a sweep may have overlapped its preparation, so a writer that dies
after its append needs no check.

**Clock skew.** `lastModified` comes from the storage's clock (a file's mtime,
an object store's server time), and `now` from the collector's. A skew between
them shifts the cutoff by the same amount. Against a 24-hour grace normal skew
does not matter. Only tests should configure a grace near zero.

**The commit outbox.** A unit's pending retry calls `appendGroup` again,
which reuses the content it stored the first time but refreshes its chunks
(`ChunkStore.refresh`: a touch, or a presence check on a storage that cannot
touch) and stores again any a sweep deleted, before it prepares
(swamp-club#3586); the writer's check runs after the append lands. An outbox entry a recovery lands days
later has no content source left. Its chunks are kept instead: every sweep
counts them as referenced for as long as the entry exists, and a recovery
checks they are present before it appends, dropping (never landing) an entry
whose chunk is missing.

**Damaged chunks.** `collect` can read and hash chunks within a byte budget
(`verifyBytes`, 0 by default), in a listing pass before the sweep. Whether a
commit names each damaged chunk is looked up once, after the pass. The sweep's
own reads of its candidates find damage too. On a storage with
`ChunkQuarantine` a damaged chunk is discarded whatever its age (see below);
without it, what verifying finds damaged is only reported. That relies on `storage/1` requiring an atomic `put`, so a
reader never sees a chunk still being written. Once a damaged chunk is gone,
the next write of that content finds it absent and stores it again. The report
says whether a commit names it. If one does, its reads were already failing.

**Only serve verifies, and only on the filesystem** (swamp-club#3617).
On a storage with `ChunkQuarantine` (`FileSystemStorage`),
`V3MaintenanceTimer` passes
`SERVE_CHUNK_VERIFY_BYTES` (64 MiB) each hourly tick, starting at a random
two-hex-digit shard prefix (`verifyFrom`): chunks at or after it first, then
the rest, each from a streamed listing of its own, so ticks cover the whole
namespace over time. `swamp datastore gc` and the CLI's retention pass
verify nothing; without serve, same-size damage is found only by a read that
fails, or by the read model's replays. Serve logs a warning when a tick finds
damage. On bucket storage (S3, GCS) serve verifies nothing: with no
`ChunkQuarantine` a pass could only report, at up to 64 MiB of reads and up
to two extra listing passes per namespace an hour. Verifying buckets, perhaps
with a smaller budget or a quarantine capability of their own, is a later
option.

**Move aside, re-hash, then delete.** A writer, or a checkout's guard, can
store a good copy of a chunk between the pass's read and its delete. So on a
storage with `ChunkQuarantine`, inside the sweep's batch (where an
overlapping writer waits), the damaged chunk is moved aside and hashed again
there: still damaged, it is removed; good now, it is put back and not
reported; gone (another process's temp-file sweep removed it), it is done. A
chunk moved aside but not judged (a failed read, an abort) is put back, and
whatever is put back gets the chunk directory barrier. A moved-aside chunk a
crash leaves is a temp file the next sweep removes. A storage without
`ChunkQuarantine` only reports what verifying finds damaged and deletes
nothing; the sweep's damaged candidates are still deleted at once there, as
before, since an unreferenced candidate a commit lands on meanwhile is stored
again by its writer's check. The report's shape is unchanged.

**Temp files.** `FileSystemStorage.removeStaleTempFiles` removes the
`.<uuid>.tmp` files a put left under `_blobs/` when it died before renaming one
into place. It removes only files older than the sweep's cutoff, so a put still
writing keeps its file. It implements `TempFileSweeper`
(`src/domain/datastore/datastore_storage.ts`), which is not part of
`storage/1`, since extension backends have no such files. `list` already skips
them. Empty shard directories are left in place. They are harmless, and
removing one would race a concurrent put's `mkdir`.

**Wired by the opt-in.** `swamp datastore gc` sweeps the checkout's namespace
with the default grace period (swamp-club#3279, "v3 opt-in"). Splitting large
`data gc` and `prune` tombstone sets across commits belongs to the data and
output staging issue.

### v3 history compaction (datastore rework Phase 3)

swamp-club#3258 lets superseded content be reclaimed. Every commit at or below
a **compaction point** is folded into a **compacted base** in `commits.db`
and deleted, so a checkout no longer needs the whole history, and chunk GC can
reclaim chunks that only deleted commits named. It is dormant: nothing in
production compacted until the opt-in wired it into the writer
(swamp-club#3279, "v3 opt-in").

**Ubiquitous language.**

- **Compaction point**: a change-feed cursor. Every commit at or below it is
  compacted. 0 before any compaction. It only moves forward.
- **Compacted base**: what a checkout holds after applying every compacted
  commit, without the files: each partition's present records (digest, and
  inline content or `BlobRef`), each data name's live versions, catalog rows
  and forward, each materialised key's ownership, and each partition's
  compacted seq.
- **Compacted seq**: a partition's last compacted commit.
- **Released chunk**: a chunk whose last reference (a stored commit or a base
  record) a compaction dropped, with the time it was released.

**Decisions** (the issue's questions, in order).

1. **One point for the whole store, not one per partition.** A checkout whose
   cursor is below the point loads the base, reconciles its files,
   `_catalog_v3.db` and state with it, then replays the commits after the
   point. A checkout at or past the point is unaffected. The read model
   catches up through the store-wide feed, and file ownership marks
   (swamp-club#3256) compare feed positions across partitions. With no commit
   at or below the point left, every later put is newer in the feed than
   every mark in the base, so ownership after a load matches a replay. A
   deleted file's ownership is forgotten in time (decision 2), and having none
   decides every later commit the same way.
   Reconciling means:
   - the files the state shows present, and the removal candidates a reset
     kept, that the base does not show, are removed;
   - files the base shows present, whose put the state does not show, are
     written; one whose chunks cannot be read becomes an unreadable record
     instead of failing the load (swamp-club#3617);
   - every removal and overwrite goes through the checkout-copy guard;
   - each data name's catalog rows and forward are replaced;
   - partitions that a partition catch-up had taken past their compacted seq
     go back to it and replay.
2. **Compacted commits are deleted**, not kept for audit with content no
   longer guaranteed. Readers would otherwise need to tell kept-but-hollow
   commits from real ones. Three things keep working without them:
   - **Retries.** Their txnIds move to `compacted_txns`, so a retry still
     returns `duplicate` with its original seq. The snapshot `priorTxn`
     lookup and the duplicate lookup read both tables.
   - **Rebuilds.** Each compacted partition gets a snapshot at its compacted
     seq when its latest is older, so a rebuild never needs a deleted commit.
   - **Head check.** It compares the head row with the larger of the last
     stored seq and the compacted seq.

   `compacted_txns` grows by one small row per commit, about 120 bytes in
   the bench below against about 2.2 KB of commit. The commit outbox bounds
   how old a retry can be, and compaction prunes rows past that bound
   (**v3 commit outbox**).

   A fold keeps a deleted file's `base_files` row (`present` 0), and
   compaction forgets it when the difference horizon of its partition passes
   the commit that removed it, so with the partition's `base_removed` rows, a
   day after the fold (swamp-club#6427). No difference is served across the
   horizon, so no copy misses the change. One row stays longer: a definition's,
   while another partition still holds a record at its key (a rename whose
   second commit never landed). A copy may have installed the new name's
   partition and not the old one's, and a fresh read model of it replays the
   old name's put, which only the mark refuses.

   A batch spends about 10 ms on this, in its last transaction, so the rows an
   older swamp left go over many batches. It reads them through
   `base_files_removed`, a partial index of the rows with `present` 0 by owner
   and removing seq, and forgets nothing without it. The walk goes from one
   partition with such rows to the next, never over every partition that has a
   horizon, and the next batch goes on where it stopped. Serve builds the index
   with `base_files_by_owner`; a store no serve opens builds it before its first
   due fold (about 0.7 s for 820 k file rows locally). The head base's fold
   forgets by the same rule, but each fold walks from the first partition again,
   so on a store with thousands of such partitions a joining member may still be
   sent some of these rows, which change nothing for it.

   Litestream replicates the deletes as page changes. Freed pages are reused
   and never vacuumed: `VACUUM` rewrites the whole file into the WAL. So a
   `commits.db` that has grown stops growing when rows expire, and does not
   shrink.
3. **GC reference rule.** `chunk_refs` becomes a count of the stored commits,
   and the base records, that name each chunk (each commit or record counted
   once).
   - A batch adds the base's references before it drops the commits', so a
     present chunk's count never reaches zero.
   - A chunk whose count does reach zero is deleted from the index and
     recorded in `released_chunks`.
   - `referencedChunks(namespace, hashes, releasedSince)` counts a chunk
     named by a commit or a base record, or released at or after
     `releasedSince`. `ChunkCollector` passes its cutoff (`now - grace`).
     Without the argument every released chunk counts, as before.
   - Compaction forgets releases older than `releasedRetentionMs`
     (`DEFAULT_CHUNK_GRACE_MS` by default), which must be at least the
     longest grace period any sweep uses.

   #3249's guarantees are unchanged: the sweep's re-check and restore, and
   the writer's post-commit check. Compaction never names a new chunk.
4. **Races.**
   - **Compaction and appends** share the store's queue, so nothing appends
     between a batch's reads and its transaction.
   - **Feed and partition reads** read the point in the same read
     transaction as their page. A read from below it rejects with
     `CommitsCompactedError`, and the read model loads the base.
   - **A page read before a compaction stays valid.** Its commits happened.
     The chunks they name stay referenced for the grace period after their
     release.
   - **The base is read in pages,** each with the point it was read at. A
     load that sees the point move starts again.
   - **A base overtaken by a compaction** (another process installed a newer
     one in the shared commit store meanwhile) is loaded again. Files whose
     owner and mark already match are kept; the catalog is reapplied for
     every name, since the base's catalog rows are not a projection of its
     versions alone (a `data.gc` expiry keeps rows the versions do not
     show). Each restart is logged with the old and new base position
     (swamp-club#4512).
   - **A load that fails part-way** has first recorded the keys and names it
     was about to touch (`load_touched_keys`, `load_touched_names`), so the
     next attempt, even against a newer base, reconciles what the failed one
     wrote.
   - **A GC sweep around a compaction:** a released chunk stays referenced
     for the grace period, and a present chunk's count never reaches zero.
     No checkout that finishes within the grace period can need a chunk GC
     deleted. One that takes longer fails on the missing chunk
     (`ReadModelApplyError`), keeps its cursor, and loads the newer base on
     its next catch-up. That commit is at or below the compaction point, so
     the read model rethrows rather than recording an unreadable record
     (swamp-club#3617), which it does only above the point. The
     checkout-copy guard never stores a released chunk again.
5. **When it runs.**
   - `CompactionPolicy` (`compaction_policy.ts`) is pure. By default it
     folds at least 500 commits at a time and keeps the newest 2,500, so a
     fresh clone replays at most about 3,000 commits after the base
     (swamp-club#3916). 2,500 sits just under where a base load costs what
     a replay does: on a filesystem v3 repo a base load took 10-14 s and
     replay about 4.5 ms a commit, so a checkout up to 2,500 behind
     replays and is never slower than before. Ordinary compaction keeps commits by count only:
     retries need no time window (**v3 commit outbox**, "Retry age").
   - `retainMs` (1 day) applies only to a retention pass
     (swamp-club#3473), which asks to fold everything before the pass and
     drops the count floor: it never folds a commit written in the last
     day. Content a remove at time T took away is gone at the first pass
     after T + max(retention period, 1 day) + 24 hours.
   - `CommitStore.compactionStatus(retention)` measures the history the
     retention allows, by count and by commit `at`. Everything from the
     first commit written at or after `since` is kept, so a writer's slow
     clock never makes a newer commit compactable.
   - **Never past the replicated cursor** (swamp-club#5375). On a
     datastore with a Litestream replica, a takeover restores only what the
     replica confirmed, so a commit folded before then would be lost with the
     old leader's base. `compactHeld` reads the handle's `replicatedMark` once
     per run and passes it as `CompactionRetention.replicatedThrough`;
     `compactionStatus` caps the fold there and counts `minCommits` over the
     capped range only. Whether a replica exists comes from configuration
     (`v3ReplicatesAt`): with none, the mark is absent and nothing changes.
     With one, the mark is the last cursor this process published, or -1
     before it publishes. A CLI process publishes at its closing sync, after
     the closing compaction, so a run the mark holds back from being due first
     syncs and publishes once (`confirmReplicated`, with the handle it was
     opened for: teardown has emptied the open handles by then), then compacts
     what the replica confirmed. A due compaction at teardown therefore costs
     one sync more than the closing sync, up to the sync deadline; an ordinary
     close pays nothing. A held run says why at info, once per cursor and
     reason: no replication is held, the confirm failed, or the replica has
     not confirmed further. The mark is the process's `publishedMarks`, which
     only grows and is not reset when a restore or a lineage move replaces the
     copy. The cap relies on a restored copy's lineage holding every cursor
     this process published, as serve's read bound already does; resetting
     the mark on a restore would also move that bound, and is left open. A
     replica that cannot confirm holds compaction at its mark and fails
     nothing. The serve read path's
     `#partitionHeadShown` relies on the same rule: anything compacted was
     replicated.
   - `compactHistory(through)` runs on the single writer (solo, or the serve
     leader): a writing CLI command at teardown, and serve hourly
     (swamp-club#3279).
   - An operator can also run one now with `swamp datastore compact
     --history` (swamp-club#5130). It uses the same policy and has no
     `--force`: dropping the 2,500-commit floor would send lagging members to
     full base loads. A run that is not due says how many commits are
     eligible against the 500 needed. The run gets a 60 s budget. Each batch
     commits on its own, so a run that runs out of budget reports what it
     folded so far (`onBatch`) as `timed_out`.
     - **Locally** it runs under the command's writer lease and fence. A
       sectioned filesystem writer takes its own commit section. It is
       refused wherever the closing compaction is skipped
       (`v3CompactionBlocker`): with no writer hold, on a serve-upstream
       checkout (which is told to add `--server`), and when the Litestream
       sidecar is gone.
     - **Through serve** (`--server`, or the implicit serve address) it is
       the `datastore.history.compact` request. A follower forwards it to
       the leader. The leader runs it through
       `V3MaintenanceTimer.compactNow`, which refuses (`not_leader`) unless
       the timer is started and holds the writer lease. It runs inside
       `runExclusive`, so never beside a tick or a retention pass. It waits
       up to 15 s for them, then answers `maintenance_busy`. It takes neither
       the gc mutex nor the sync gate, because a retention pass holds the
       mutex while it waits for exclusivity. Stopping the timer aborts a run
       in flight. Members install the newer base afterwards, as after an
       hourly tick.
6. **Run records.** `resolveRunArtifact` (`run_artifact_resolution.ts`)
   resolves a run's `dataArtifacts` ref (dataId, name, version). It returns
   the live version only when it is evidently what the ref's producer wrote,
   and otherwise "content no longer available":
   - the version must be live, with the ref's `dataId`;
   - a ref carrying `sha256` decides by content;
   - a version that records a workflow run must name the producer's run;
   - otherwise (a method run, or report data that records no run) it must
     have been created within the producer's start and finish. An output
     that never finished resolves nothing.

   The one case left: another writer deletes and re-saves the same top
   version inside the producer's own window. That keeps the `dataId`
   (`Data.withNewVersion`), and nothing in today's ref tells the two apart.
   The opt-in closes it by recording the content's `sha256` in new refs
   (swamp-club#3279). The
   time window also assumes the producer and the writer share a clock, which
   holds while one process writes both.

**The fold.** `foldCommit` (`compaction.ts`) applies one commit to the base
with the read model's own rules, extracted to the domain so there is one
copy:

- `materialisation.ts`: final key states, the #3256 ownership rule,
  `lexicalRefusal` and `lexicalConflict`;
- `projectCatalog`;
- `catalog_state.ts`, the catalog store's semantics as a value. That includes
  ending a name's forward when an upsert becomes its latest row, as
  `CatalogStore.upsertNewVersion` does.

The base has no files, so refused keys and file/directory conflicts are judged
from key strings against the base's present files. That is what the read model
finds on a cache holding only materialised files. Like replay, a cache holding
other files can differ (see "Path conflicts" above). A key refused only by
its resolved path (a state directory placed inside a synced one) passes the
lexical check, so the load drops its ownership when the guards skip it, as a
replay records none. Catalog rows are stored as
versions and take their metadata from the live versions, which they always
equal. A row that is not live fails the batch.

**Schema.** `commits.db` version 3 adds:

- `compaction` (the point);
- `compacted_partitions`, `compacted_txns`;
- `base_records`, `base_versions`, `base_catalog`, `base_forwards`,
  `base_files`;
- `released_chunks`.

It also turns `chunk_refs` into a count, backfilled from the stored commits by
#3249's rule. `_read_model_v3.db` version 3 adds the load's staging tables
and its touched keys and names.

**Batches and crashes.** `compactHistory` folds up to `COMPACTION_BATCH` (250)
commits per batch:

1. read and parse the rows;
2. rebuild the snapshots the batch needs, writing each in its own
   `BEGIN IMMEDIATE` as it is rebuilt, before any of the batch's commits is
   deleted;
3. fold in transactions of about 50 ms each. Each one checks the point and
   the fence again, folds, moves the txnIds, drops the references, deletes
   the rows and moves the point to its last row, as a smaller batch would.

A point or a partition that changed meanwhile means another process is
writing the store, and the batch says so rather than report damage.

Each batch takes its own turn on the store's queue, and appends queued during
it run before the next batch. A batch ends its turn on a time budget
(`COMPACTION_BATCH_BUDGET_MS`, 1 s, as the chunk sweep's
`SWEEP_BATCH_BUDGET_MS`), so an append waits about that long, never a whole
250-commit batch (swamp-club#5375):

- reading and parsing stop at a quarter of the budget, after at least one row;
- rebuilds go in order of each partition's first row, and a snapshot's write
  counts against the budget as its rebuild does: on a filesystem bench of
  8,000 commits over 2,000 partitions the writes, not the rebuilds, held a
  batch for 0.7 s. Past half the budget no further rebuild starts, and the
  batch keeps only the rows before the first partition left without its
  snapshot. The first rebuild always runs, so every batch folds;
- the fold ends after the slice that spends the budget. That slice prunes
  compacted txnIds and removed base rows as a batch's last slice does, so a
  run its own budget stops still prunes. The next batch finds those
  partitions' snapshots already current and rebuilds none of them.

One partition's rebuild is the floor: it is not split. `onBatch` progress
carries the batch's `lastBatch` (duration, rows folded, rebuilds, rows carried
to the next batch), and the compaction span records the longest batch. The
retention pass and the closing compaction go through `compactHistory`, so both
batch this way.

A failure or a crash leaves a batch whole or absent.
`integration/datastore_v3_compaction_test.ts` stops one with an injected
failure, and with a Worker terminated inside the transaction, and compares
every table with the old state.

**Measured** on an Apple M5 Max (`scripts/bench_commit_compaction.ts`). One
model partition has 11,000 commits, each saving a new version of one of 50
names. In the "growing" history most versions stay live; in the "churning"
history each commit deletes the previous version.

| History | Batch | Mean ms per batch | Max ms | WAL bytes per batch | WAL bytes, appending as many |
|---|---|---|---|---|---|
| growing | 250 | 143 | 272 | 1.0 MB | 4.1 MB |
| growing | 1,000 | 483 | 907 | 2.9 MB | 4.2 MB |
| churning | 250 | 19 | 36 | 0.7 MB | 4.1 MB |
| churning | 1,000 | 71 | 105 | 1.4 MB | 4.2 MB |

A batch holds the write lock and the event loop for its whole fold. The fold
is cheaper for a churning history: a growing name's live versions are parsed
once per batch, and there are many more of them. 250 keeps the worst case
under about 0.3 s. A batch writes less WAL than the appends it replaces.

Over cycles of 2,000 churning appends, each followed by a compaction that kept
the newest 500 commits, `commits.db` reached 9.3 MB after 16,000 commits,
against 35.6 MB uncompacted. It keeps growing by about 120 bytes per commit:
`compacted_txns`, as above. Freed pages are reused: about 1,000 stay free.

A fresh checkout of the 11,000 churning commits took 165 s to replay them all,
most of it one durable write per file, and 0.6 s to load the base. A load
costs O(live state), not O(history).

**Done by the opt-in** (swamp-club#3279, "v3 opt-in"): compaction runs on the
writer by `DEFAULT_COMPACTION_POLICY`; run-record artifacts resolve through
`resolveRunArtifact`, and new `DataArtifactRef`s record `sha256`. Pruning
`compacted_txns` came with the commit outbox (swamp-club#3490).

### v3 team-mode copies: following serve's compaction, catch-up by difference and bounded recovery

A member's serve-mode copy of the commit log must stay bounded and cheap to
bring current, and recovery and rebuilds must not grow with history. This
section records the agreed design. Its mechanisms are built one at a time. Each
one keeps the read model's correctness rule (a targeted path equals a full
rebuild, row for row) and sits behind the same refusals that send recovery from
a fast path to a slow one: `#targetedFallback`, `#boundedScopes` and
`sameStoredVersions` in the read model. Figures are marked (M) measured or
(I) inferred. The measurements come from the dogfood VMs' 44 h team-mode
history (52,548 commits).

**What the code does today.**

- **Serve's leader compacts by two rules.**
  - The hourly maintenance tick folds by count: it keeps the newest 2,500
    commits and runs when at least 500 are foldable (`DEFAULT_COMPACTION_POLICY`).
  - After every hourly retention pass, `compactRetentionQuietly` folds
    everything older than 24 h with no count floor (`compactionBound` with a
    cutoff).
  - At 1,100-1,700 commits an hour under load (M), the count floor is passed in
    about 2 h. So **a member idle for about 2 h of others' work is behind
    serve's compaction point. That's the everyday case, not the weekend one.**
- **A member copy is a follower store.**
  - Serve leaves out commits the caller may not read, so its partitions have
    seq holes.
  - Its cursors are its own, not serve's. It stores its own landed commits as
    soon as they land (`applyStamped`, `catchUpPartition`), ahead of other
    partitions' commits serve ordered before them. A commit reply carries no
    serve cursor.
- **A copy never compacts** since the exit-time fold was removed: folding at
  exit stalled every member at once. So a copy grows without bound (about 54 MB
  in 44 h, M).
- **A copy behind serve's point** reloads the whole base (`installObservedBase`).
  The read model then reloads every file and catalog row (`#loadBaseNow`).
- **Serve's base is filtered per caller,** by the changes feed's rule.
- **Serve's own follower copy** takes the leader's commits at the leader's
  cursors (`appendFromLeader`). It never compacts, because the maintenance
  timer runs only on the leader.
- **Partition sizes are heavily skewed** (M):
  - 4,309 partitions;
  - base records per partition: p50 4, p95 4, max 78,735;
  - the top three (model `command/shell` partitions) hold about 78 % of
    files, and the hottest takes 17 % of commits (124 an hour at p50, 742 at
    the max);
  - no record key is under more than one partition (0 of 182,785), and there
    are no file/directory conflicts across partitions.

#### Base install by partition (a copy follows serve's compaction; catch-up by difference)

One primitive serves two needs: a caught-up copy following serve's compaction,
and a behind copy catching up. A copy installs **serve's base** for each
partition where serve's compacted seq is past its own. It drops its commits at
or below that seq. **There's no local fold and no local partition rebuild.**

- **Threshold:**
  - a partition with **≤ 1,000 base rows** is installed whole;
  - **above that, by difference:** only the rows that changed since the copy's
    last install from serve.
  - A hot partition is the one serve's folds keep advancing, so installing it
    whole each time would cost O(partition size), like the exit-time fold did.
- **Serve's store** records, per base row (`base_records`, `base_versions`,
  `base_catalog`, `base_forwards`), the `changed_seq` of the fold that last
  changed it. A fold writes only the version and catalog rows a commit
  changes, so a difference carries those rows and never a name's unchanged
  versions. It records the rows a fold deletes in `base_removed`, and keeps a
  **difference horizon** per partition.
  - `base_removed` is pruned after the retention age, or under a size cap, and
    the horizon moves with it. The `base_files` rows of files deleted at or
    below the horizon go too ("v3 history compaction", decision 2).
  - A copy that installs by difference is never told of that, so it forgets
    them itself. It stamps each such row with the seq it had installed when it
    next installs, and drops the row once a reply's horizon has reached that
    seq. So it keeps a row at least as long as serve does. An idle partition
    keeps its rows until its next install, and a definition's partition until
    it is installed whole: the old name's put its mark refuses may be in a
    commit the copy has not folded, where the base does not show it.
  - A difference request below the horizon answers "gone", and the copy
    installs the partition whole.
- **Serve's API**, read-only and behind the per-caller filter:
  - `GET base/index`: each partition the caller may read (whole, or its data),
    with its compacted seq, base row count, difference horizon, and whether
    another partition owns a key under its records;
  - `GET base/partition?partition=P`: P's whole base;
  - `GET base/partition?partition=P&since=S`: P's rows with `changed_seq > S`
    and its removals after S. 410 below the horizon, 413 past the row limit;
  - `GET base/partition?partition=P&paged=1[&after=T]`: P's whole base a page
    at a time, for a partition too large to read at once;
  - `POST base/partitions` with `{"partitions": [{"partition", "since"?}],
    "limit"?}` (at most 256, rows capped as one `base/partition`): each
    partition as `base/partition` reads it, through the same per-partition
    reader, so its access is judged as it is read and an unreadable one is
    `not-found`. One the reply has no rows left for is `deferred`. It is a
    read sent as a POST only because its request is a list, so a follower
    answers it and it never counts as a write. Advertised as
    `base-partitions` (swamp-club#5451).
- **The copy** records, per partition, whether its base came from serve and at
  which seq.
  - A difference applies only to a base that came from serve. Equality holds by
    induction from the last install.
  - A full base load is serve's base row for row, so it records every partition
    as serve-sourced at its seq.
  - A partition the copy compacted locally (before this design) is equal to
    serve's only by projection, so it's installed whole once.
- **One install, per partition, in one transaction under the copy's writer
  lock:**
  1. replace (or, by difference, upsert and delete) the partition's base rows
     and `compacted_partitions`;
  2. adjust `chunk_refs` and `chunk_partitions` per row, and release a chunk
     whose count reaches zero, as a fold does;
  3. write file ownership with its mark **rebased** to where the partition's
     last commit at or below the new seq stands in the copy, which may lack the
     one at that seq when serve left it out. When the copy holds none of them,
     it stays where the partition's files stood, never below. Serve folds the
     feed in order, so a put its base does not show, of any partition, is later
     than that, and one its base has passed over is earlier. A mark past it
     would hide another partition's newer put of the key, as after a rename,
     from a read model built from the copy (swamp-club#6482);
  4. remove the commits it folds, **recording the txnIds of the commits it
     removes** in `compacted_txns`, as a fold does;
  5. move the copy's compaction point to just below its oldest commit not yet
     in the base.
- **Which commits an install removes:**
  - **whole** (up to 1,000 base rows): every commit at or below the seq; the
    partition's snapshot at that seq is rebuilt from the copy's own commits,
    which is cheap at that size, unless the copy already has a snapshot at or
    above the seq, which is kept (a rebuild below it would replay from seq 1,
    over commits an earlier base took);
  - **by difference:** only down to the partition's latest snapshot, so no
    snapshot (a body of every record) is ever rewritten. The commits kept
    between that snapshot and the seq are **history-only**: a partition
    rebuild reads them, but the change feed never serves a commit at or below
    its partition's compacted seq. They are a contiguous suffix of the
    partition's history, so even a replay of them over the base would be
    idempotent; the filter saves the work.
- **The compaction point** moves only past commits that are in the base, so a
  fresh read model loads the base and replays what follows it. While another
  partition's older commit holds the point at 0, the feed refuses nothing, and a
  member's read model, which allows for commits serve left out, would build
  without the folded ones. So a read model at cursor 0 looks for a partition
  folded past what it applied and loads the base for one (swamp-club#6483). An
  install never folds a commit the live read model has not applied, so the point
  never passes the live read model and never forces it to reload the base.
- **Refusals that fall back to the full base load:**
  - a touched chunk's `chunk_partitions` counts sum above its `chunk_refs`
    (they may sum below it: an index row can be missing and fails closed);
  - the base index reports a contested key. None exist today, so this is a
    guard only;
- **The outbox is never touched**: it is a file of its own beside
  `commits.db`, and serve cannot have folded a commit it never acknowledged, so
  an install needs no outbox check.
- **Never drop a commit still in the copy's outbox.** The install records the
  txnIds of the commits it removes, and the copy's own landed work is always in
  its own commits, so a retry of a folded commit is still a duplicate.
- **A divergence truncation** that would remove a history-only commit is
  refused as compacted-past, which takes the existing restore path.
- **A copy with any serve-sourced partition never compacts locally**: its
  history-only commits are already in the base.
- **Forwards are partition-local:** a forward's target is a bare name, resolved
  at read time in the same model's catalog.
- **The read model is untouched** for a caught-up copy: it has applied every
  commit an install folds.
  - A behind copy's read model applies the difference by name, using targeted
    recovery's restore and catalog steps scoped to the reinstalled partitions.
- **When it runs:**
  - **A caught-up copy:** in the success teardown, after the datastore sync and
    before the datastores close. It is capped at 1 s, installs only, and is
    skipped when another process holds the copy's writer lock, so it is not the
    unbounded exit fold the exit path once ran. Against a serve that names
    `base-partitions`, the whole (small) partitions are read many to a request
    and installed in one transaction per batch: each partition is prepared (its
    checks and rebuild) before the transaction, then all are applied in it, so
    the writer section never spans the read. A first batch of 4 measures the
    cost; each later batch holds what the budget left fits at that cost. A batch
    whose install fails rolls back whole, and its partitions are installed one
    at a time from the same reads, so a partition whose install is refused is
    refused alone and the batch is not read again. A batch read serve refuses
    hands its partitions to one at a time in the same command, and the copy
    records the refusal, so the next command reads one at a time from the
    start: a refusal that spent the budget would otherwise defer the backlog at
    every command. A serve that refused once is batched again the command
    after. One partition at a time fit 3–4 into the 1 s budget on r8 (a read of
    about 200 ms and an install of about 130 ms each), leaving about 970 of a
    fold's partitions deferred, so every command paid the whole second. Batched, r8's near member drained a
    218-partition backlog at 4 a command (about 125 ms a partition in the batch
    read and again in the batch install, against about 1 ms locally at 80 k
    commits, M), then followed each later fold within a command and was idle in
    between (follow p50 922 → 4 ms). Spans split that per-partition cost: the
    copy's `follow.prepare`, `follow.begin` (the wait for its write lock) and
    `follow.apply` under `follow.install_batch`, and serve's
    `swamp.serve.datastore.base_partitions` with its store reads (`store_ms`)
    apart from judging access (`judge_ms`). Otherwise one partition per
    transaction; the budget stops it only between partitions (or batches), and
    it never starts one whose estimated cost exceeds what is left. Following
    stays at the command's end: the CLI has no window after its exit, and a
    detached follower would hold the copy's writer lock while the next command
    waits for it. It runs when the copy holds at least 2,500 foldable commits
    (above their partition's compacted seq) and serve names `base-difference`.
  - An active member has about 100-160 partitions an hour (M), and about 750
    changed rows an hour per hot partition (M: distinct keys over 5 h). That's
    tens of ms (I).
  - **A behind copy:** the first command takes **one bounded batch,
    ≤ 5 s for a day away.** A day is about 2,500 partitions (M): about 10 k
    rows whole, plus the hot partitions' changed rows (≤ about 40-50 k, I).
    Anything left continues at later commands' tails.
  - **A hot partition installed whole** (its first install, or past the
    horizon) is **staged a page at a time** (`GET base/partition?paged=1`)
    into the copy's staging tables, at command tails within their budget and
    resumed by the next command from a stored page marker. Once staged, it is
    swapped in by one set-based transaction, so no reader sees half of it,
    and only when the swap's estimated cost fits the budget left
    (`SWAP_MS_PER_ROW`, measured on r8: a 7,044-row swap of a real copy took
    about 100 ms locally once its file rows were indexed, and r8 runs about
    five times slower). A complete staging whose swap no budget fits, under the
    row cap below, swaps anyway as the first work of a command given a whole
    budget (a command's first followed copy gets the whole of it): such a swap is not budget-bounded once started, and its span is
    the one follow span allowed past about 1.5 s. A staging under way, complete or not, goes first,
    before any read, so reads cannot spend the budget it needs: r8's far member
    showed a staging left until after the reads never got a page. While other
    partitions wait, an incomplete staging's pages leave half the budget to
    them, since a fold of the staged partition restarts it and could otherwise
    take every budget; a complete staging's swap gets the whole budget. One
    partition is staged at a time;
    serve moving to a new seq mid-staging starts it over, and a swap that is
    refused clears its staging so it never blocks the next partition.
  - **A difference that cannot be installed at a tail** (serve has forgotten
    its removals, or it is too large for a whole 1 s budget, by serve's 413,
    by its size, by the reply's byte limit, or by a read that had most of a
    budget and still did not arrive) is staged and swapped in whole instead,
    never deferred for good. Its staging starts in the same command, and its
    first page is fetched even when the read that found it spent the budget:
    left for a later command, the same read would spend that budget again. A
    passing failure to read a difference (a 5xx, a reset) is refused for that
    command only and keeps the difference path.
  - **A read already paid for is installed**, even past what the budget has
    left, when its install fits one whole budget; the next partition then waits.
    Dropped, the same read would be repeated by every command: on r8 a far
    member spent about 1 s a command for an hour that way, reading the same hot
    differences (about 430 ms each) and installing none. So a command overruns
    its budget by about one install or one staging page, and **every command
    with a backlog either moves it on (an install, a staged page, a swap or a
    refusal) or asks serve nothing.** Each read's cost, used or not, raises the
    cost the command expects of the next, so no read starts that the budget left
    cannot pay.
  - **Per-partition cost is index lookups, not scans** (swamp-club#5460). r8's
    stores hold about 820 k file rows; every per-partition base read and install
    looked a partition's files up by owner with no index on it, a walk of every
    file row (43–50 ms a query locally, about 120 ms a partition on r8).
    `base_files_by_owner (owner, namespace, record_key)` answers it in
    microseconds. Without statistics, which a store never has, SQLite keeps the
    primary key over the new index, so the owner queries say `+namespace`, and a
    test asserts each plan. The index is outside the migrations, as the run-tail
    index is, so `user_version` does not change and older binaries open and
    maintain it. It is never built at open: a large store takes seconds (about
    3.4 s cold locally). serve builds it once before `leadership.start`, after
    the boot hold, and a member's follow builds it once per existing copy on the
    first command with partitions to install, which defers its work
    (`indexing`): a one-time cost per copy after the upgrade, outside the 1.5 s
    follow bar. Both build in a Worker on a connection of their own while the
    store's queue is held, so the event loop keeps renewing leases and the
    process's own writes wait in the queue rather than on SQLite's busy timeout.
    The Worker's connection turns auto-checkpoint off, as every connection to a
    replicated store must, and opens under the commits.db gate, held shared from
    the main thread for the Worker's life. A failed build leaves a marker beside
    `commits.db`, so later commands leave the index alone for an hour rather
    than each paying for a failing build; a store closed under the build leaves
    none. A file that replaces a store by rename carries the index or leaves it
    to the next build: a fresh copy's base load stages into a file created with
    it (about 0.7 s more per 810 k file rows locally, what building it
    afterwards costs, spread across the load's pages), and a restore takes the
    replica's, which has it once the leader has built it; a serve whose restore
    predates that builds it at its next start. Every query is correct without
    the index, at today's cost. An install also moves the compaction point by
    searching unfolded commits only above it, since none lies at or below it;
    the unbounded search walked every history-only commit (about 400 ms cold on
    a real copy).
  - **A staging page that fails with at least half of a full 1 s budget** (a
    small leftover budget's end says nothing about the page) halves its
    page size for the next command (down to 50 entries), remembered per
    partition until it is swapped in; a page cut short by the end of a budget
    keeps its size. **Serve refusing a page** (a 4xx, such as a token from
    before a takeover) clears the staging, which starts over.
  - **A staged partition above the swap row cap** (`MAX_SWAP_ROWS`, about
    333 k rows; a cap of rows, not of the estimate, so an accurate estimate
    does not park smaller partitions) is refused, its staging cleared, and the
    partition marked to wait for the copy's next full base load. That load
    records it as serve-sourced, after which it follows by difference, and the
    mark goes with the rest of the copy's content. The next hot partition is
    staged meanwhile.
- **One read model per copy:** a member's serve copy lives under its own
  checkout's `.swamp/`, as its read model does, so the read model an install
  checks is the only one that reads the copy's feed.
- **Read grants:** whether a caller may read a base record follows its
  partition, its key and the caller's grants (`baseRecordReadAccessOf`), never
  the content a fold writes, so no fold can make a record a caller held
  unreadable to them. A difference is filtered as the change feed is, and a
  grant or rename change takes effect from then on in both. Neither deletes
  what a copy already holds; a whole install (after a full base load, or past
  the horizon) reconciles it, as it does today.
  - **Fallback to the full base load** when the difference's estimated rows
    exceed the whole base's.
- **Asking serve's index:** serve keeps its newest commits uncompacted, so a
  member copy sits above the 2,500-commit trigger most of the time. A copy
  records when it last asked serve's index and whether it found nothing to do;
  after a run with nothing to do it does not ask again for 10 minutes (serve
  folds hourly), unless a staging is under way. Partitions that only wait for a
  full base load (contested, or too big to swap) do not count as work. Serve
  answers the index from one read per compaction point.
- **"Too big to swap"** is judged against the fixed 1 s budget, never against
  the share another copy left in the same command, which only defers it.
- **Observability:** `swamp.datastore.v3.follow_compaction` records, per
  command, the budget used, the partitions installed, deferred and refused, the
  pages staged and partitions swapped in, and the rows written. Its children
  `swamp.datastore.v3.follow.stage_page`, `.swap` and `.install` each name their
  partition and rows, so a single swap or install is timed on its own.
- **Serve's own follower copy** isn't covered. Under the physical-follower
  takeover design it's a byte-identical copy of the leader's lineage and takes
  the leader's compaction with it. If that design isn't in place when this
  ships, the follower folds locally through the leader's published point in
  the background: its cursors already match the leader's.

#### Retention

- **Age:** `retainMs` is 72 h. **Count:** a cap at the lower of:
  - **the replay budget:** the commits a returning member can replay within
    30 s. The read model's catch-up costs about 14 ms per commit (I, from 160
    commits in 2.1-2.3 s), so that's about 2,000-2,500 today;
  - **32 MB of retained commit bodies,** about 30 k commits at about 1 KB each
    (I).
- Both the hourly fold and the retention fold use the cap.
- **Under load this keeps today's floor,** and **base install by difference
  carries everyday catch-up.** The 72 h age governs only quiet datastores.
- No compaction waits for members: serve keeps no member positions, and
  catch-up by difference covers the case.
- A retained log costs a cold restore about 37 ms per MB (I; restore cost
  follows the replication tail since the last snapshot more than the database
  size). Under the physical-follower takeover design it doesn't slow takeover.

#### Recovery: the catalog undo log

- **What's recorded:** every catalog write records the pre-images of the rows
  it changes (catalog rows, live versions, and the file entries the catalog
  owns), in the same transaction, keyed by the writer's unit and instance.
- **When a unit's rows go away:** once its commits are in the log and the read
  model's state cursor is past them.
- **Recovery after a dead writer:**
  1. restore the dead writer's pre-images in reverse;
  2. apply only the commits after its start, for those names.
- **What it removes** (on 17 names, 73,856 actions, M):
  - the catalog write, which re-applies whole histories (13.9-21.9 s);
  - the history read (about 14 s);
  - most of the scan (21.2 s).

  Restoring files the writer changed stays per name.
- **It's a fast path.** Recovery falls back to targeted recovery, then to full
  recovery, when the undo rows are missing, incomplete, or from another writer
  instance, datastore identity or lineage.
- **The compare step** stays, on a sample of names, until crash-point
  differential tests prove undo-then-apply equals targeted recovery.
- **The cost on every write** (an extra insert per changed catalog row) is
  measured before the mechanism ships.
- **Takeover:** the undo log is local to a copy's read model. A takeover that
  restores or reseeds the copy discards it in the same step that resets the
  read model's state, and recovery falls back to targeted recovery. It's never
  carried across a lineage change.
- A copy written before the undo log existed takes the fallback on its first
  recovery.

#### A moved filesystem datastore with a replica

- **Today:** `v3CommitsDbPath` keys the local copy by a hash of the
  datastore's canonical absolute path. A move restores in full, starts a new
  lineage, and leaves the old copy directory behind. Bucket datastores and
  member copies aren't affected.
- **The key:** a datastore inside the checkout is keyed on its path relative
  to the checkout; one outside keeps the absolute key.
- **Migration:** on open, if the new key's directory is missing and the old
  key's exists, it's renamed once, under the writer lock.
- **Orphans:** a sweep removes copy directories whose datastore identity
  matches no configured datastore.
- **Datastore identity** (the commit log's lineage or store id) is recorded in
  the view record and in each copy directory. That's also what tells a deleted
  external datastore (a different identity) from a moved one (the same
  identity), which an old view record without a repo id can't.
- The view record's rewrite without the writer lease after a move stays as is:
  two views of one checkout aren't supported. A conditional write would close
  it.

#### Bounded full rebuild (proposed, pending the joining measurement)

- **Today:** a full rebuild replays every retained commit in order, and the
  replay guard makes per-file chunk calls. That's about 1,988 s on serve's copy
  and 536 s on a member (M).
- **Joining** (a fresh member clone plus its first `data list`) is 37.5-40.7 s
  against v2's 2.95-3.61 s, and it grows with history (M).
- **Targets:** a full rebuild under 60 s, and joining at most 1.5× v2.
- **Proposed:**
  1. base first, then replay only the retained log, which the retention cap
     bounds;
  2. install and replay partitions in parallel, since none are contested;
  3. write the catalog first and answer `data list` from it, then the files in
     parallel batches;
  4. batch the replay guard's `missing`, `verifyParts` and `putParts` calls per
     page, still storing and syncing chunks before any file that references
     them.

  The read model writes every file eagerly today, and readers open files from
  disk, so lazy files would be a new mechanism.

- **Measured breakdown of joining** (r8 team c, a fresh member's first `data
  list`): 75 s near and 100 s far, in two serial phases.
  - **The copy's catch-up: 26 s near, 52 s far.**
    - Paging serve's base: 80 pages of 5,000 entries.
    - The feed: 2,507 commits.
    - The local install: about 13 s.
  - **The read model: 49 s, near or far.**
    - `load_base`: 36 s. That is staging, a 12 s net plan that exists only
      because of the tail, and about 39 k file writes.
    - The tail's replay: 14 s.
  - Only paging depends on distance, and the tail overwrites half the base's
    file writes. **A join base cut at serve's head** is the answer: see
    **Team mode: joining from a head base**.

#### Compatibility

Serve's store and member copies share one `commits.db` schema. Base install by
partition adds `changed_seq`, `base_removed`, the per-partition horizon and the
copy's per-partition source marker.

| Case | Rule |
|---|---|
| A new member and an old serve | The new serve names a `base-difference` feature in the datastore features header. Without it, the member doesn't compact its copy and takes the full base load when behind. It never fails. If the feature disappears mid-run, it stops between batches |
| An old member and a new serve | Unaffected: the endpoints are additive, and existing responses gain no fields |
| A new store opened by an older swamp | Refused before anything changes, with `datastore_v3_schema_newer` ("upgrade swamp"). It's a downgrade barrier, like every schema bump |
| A member copy after a downgrade | The same refusal, never treated as corruption. Upgrade again, or remove only `commits.db` and its `-wal` and `-shm`, keeping `commits-outbox.db`: the older swamp loads the base and flushes the outbox |
| A follower older than the leader | It refuses the leader's newer lineage: followers are upgraded before the leader |

- **No per-row backfill.** Rows present before the upgrade keep a NULL
  `changed_seq`. The migration writes one horizon per partition at its
  compacted seq, so a difference request below it answers "gone" and NULL rows
  are never returned as changed.
- **A re-upgrade after a rollback** resets every horizon, so no copy applies a
  difference across writes an older swamp made.

### v3 stream directories (datastore rework Phase 3)

swamp-club#3278 answers where `audit/`, `telemetry/`, `logs/` and `files/`
live on v3. swamp-club#3233 recorded them as synced, append-only streams with
no v3 home. A trace of every writer and reader in `src/` shows that none of
them is written through the datastore on any backend, so the answer is that
they stay repo-local, on v3 as on v2. Nothing changes on v2.

**Ubiquitous language.**

- **Stream directory**: one of `REPO_LOCAL_STREAM_SUBDIRS`
  (`record_path_guard.ts`): `audit`, `telemetry`, `logs` and `files`. Each is
  a datastore directory by name, in `DEFAULT_DATASTORE_SUBDIRS`, with no
  writer that resolves it through the datastore.
- **Run log**: the plain-text `.log` file beside a run or output record. It is
  not in `logs/`.

**What each directory holds, and who reads it.**

| Directory | Writers | Readers | Other checkouts or nodes |
|---|---|---|---|
| `audit/` | Agent-hook command audit (`JsonlAuditRepository`, `commands-YYYY-MM-DD.jsonl`, 7-day retention) and vault audit (`JsonlVaultAuditRepository`, `vault-audit-YYYY-MM-DD.jsonl`, no retention). Both build `swampPath(repoDir, "audit")`, the checkout's own `.swamp`. | `swamp audit`, `swamp doctor audit`, `swamp vault audit-trail`, serve's `audit.timeline` and `vault.audit-trail`, all on the node's own disk. | Never shared: each serve node shows only what it recorded. |
| `telemetry/` | None in the repository. The spool is user-global (`globalTelemetryDir()`), uploaded over HTTP, with `flush-state.json` beside it recording the last flush. `migrateRepoTelemetryToGlobal` drains a legacy repo-local spool. | `swamp telemetry stats`, over the user-global spool. | Not a datastore concern. |
| `logs/` | None. | None. | Nothing to share. |
| `files/` | None. `repo init` stopped creating it as unused (commit `b703d746`), and `DEFAULT_DATASTORE_SUBDIRS` copied it from the old subdirectory list (`153e19a5`). | None. | Nothing to share. |

Two neighbours complete the picture:

- **Run logs.** `RunFileSink` writes them under the checkout's own
  `.swamp/outputs/` and `.swamp/workflow-runs/`, beside records that do go
  to the datastore. Records store `logFile` relative to the repository. The
  logs were already local-only, by swamp-club#3257 and #3266, so another
  checkout reads the record and finds no log. Workers send their output back
  to serve, which writes it into its own run log.
- **Method file outputs** are data records under `data/` (`createFileWriterFactory`,
  `.../<version>/raw`). Their paths are never stored: CEL's `.path` is
  derived on each checkout. v3 already commits them as data, with the rule
  that chunks land before commits.

Serve's tamper-evident audit log is not in `audit/` either. `StoreSink`
writes `events/<date>/<sequence>-<uuid>.jsonl` objects to a control-plane
store: a dedicated audit datastore's store at `audit/<target>/`, or the main
datastore's at `_audit/<target>/`. Control-plane keys are already outside the
commit log, and `audit-wal` is always-local.

**Decisions.**

1. **The model is repo-local (option (c) of the issue) for all four.** This
   is v2 parity, not a change: a v2 datastore never holds them either.
   Neither the commit log (a) nor a separate stream area (b) has a writer to
   serve. A wish to share one, such as a cluster-wide vault audit trail, is a
   new feature with its own design, built against a real writer.
2. **No commit may materialise into a stream directory.** They are left out of
   `MATERIALISED_SUBDIRS`, so the read model's key guard and history
   compaction's fold both index such a key but never write it. In solo layout
   the cache root is `.swamp/` itself, so a key at
   `audit/commands-<date>.jsonl` would otherwise overwrite a checkout's own
   audit trail.
3. **Ordering.** No commit names a stream file, so there is nothing to order.
   Method file outputs keep data's rule.
4. **GC and compaction.** None of the four enters the commit log or
   `storage/1`, so chunk GC and compaction never touch them. Their own
   retention is unchanged: the command audit's 7 days, run GC's log sweeps,
   and serve's `retention.days`.
5. **Every backend.** The answer is the same on filesystem, S3 and GCS, so
   there is no storage format to carry into Phase 4. The S3 and GCS
   extensions' `resolveCachePath` returns `undefined`, so their sync cache is
   core's, under `~/.swamp/repos/` (`cache_directory.ts`), never a
   checkout's `.swamp`. An extension that pointed its cache at the checkout's
   `.swamp` would be the one way v2 could sync these directories.

**Fitness rules** (`integration/datastore_v3_rules_test.ts`, rule 10):

- every stream directory is a datastore directory, not always-local, and not
  materialised;
- no production call of `resolvePath` or `dsPath` names a stream directory
  (the pinned list is empty);
- every production file that uses a stream directory's `SWAMP_SUBDIRS` name is
  pinned, so a resolver call through a variable is still reviewed.

**Left to the opt-in.**

- A writer that needs a stream directory synced gives it a v3 home first. The
  rules above fail until it does.
- v3 `datastore setup` creates and migrates nothing, the stream directories
  included (swamp-club#3279). v2 setup leaves them, and the run logs, in
  `.swamp` on every backend (swamp-club#3281); it still creates the empty
  stream directories at a new filesystem path.
- A v3 provider used as serve's dedicated audit datastore must still offer a
  control-plane store.

**Tests.** `integration/datastore_v3_stream_dirs_test.ts` runs two checkouts
on one datastore with the production writers, on v3 and on v2. The second
checkout reads none of the first's audit, vault audit or run log, and on v3
no commit names a stream key. After compaction and chunk GC the writer's files
are unchanged, and a checkout rebuilt from the compacted base holds none of
them. A commit keyed into each stream directory is indexed but never
materialised. `record_path_guard_property_test.ts` checks that every key under
a stream directory is refused, and that every other key gets the same answer
as before.

### v3 opt-in (datastore rework Phase 3)

swamp-club#3279 makes v3 usable: a new, empty filesystem datastore can be
created in the commit-log format, and every command and serve handler works on
it. Nothing changes for v2 datastores. S3, GCS and extension datastores take
v3 from Phase 4E (see **v3 on S3 and GCS**); multi-writer and team mode are
Phase 5; migrating v2 data is Phase 6.

**Setting it up.** `swamp datastore setup filesystem --path <dir> --format 3`.

- The `.swamp.yaml` key is `format` (2 or 3) on the `datastore:` block. On an
  extension datastore, `format: 3` needs a provider that can host v3, which is
  checked where the provider is built (**v3 on S3 and GCS**); format 2 there is
  the default and is read as no key.
- The target must be absent or an empty directory, checked with `lstat`, so a
  symlinked target is refused too. The repository's current datastore must
  hold no records under its datastore directories (the stream directories and
  the catalog aside): v3 starts empty, and migrating records is Phase 6.
- Setup writes the marker `{format: 3, minReaderFormat: 3, writtenBy}` first,
  then `commits.db` and `_blobs/`, then `format: 3` into `.swamp.yaml`. A crash
  before the marker leaves an unmarked empty directory; the marker writer
  refuses to replace an existing marker. Setup creates no datastore
  subdirectory and migrates nothing.
- The checkout's own `.swamp/` is checked for records even under
  `--skip-migration`, and a current datastore that cannot be read refuses
  setup, as on v2.
- Setup refuses, before it inspects the target, a repo bound to a reserved
  namespace and a materialised subdirectory that links out of its cache root
  (swamp-club#3691; "Reserved namespace names", and "Materialised
  subdirectories stay in their cache root" under "v3 read model").
- A repo already on a v3 datastore is never moved by setup, to v2 or to
  another v3: its records live in the checkout and its commit log, and
  migrating v3 data is Phase 6. A v2 setup onto a datastore that is already v3
  is refused too: v2's migration would copy the repo's records into it, where
  no v3 checkout reads them.
- The marker is written by linking a complete temp file into place, so of
  two concurrent setups exactly one creates the datastore. On a filesystem
  without hard links (exFAT, FAT32, some SMB and NFS mounts) it falls back to
  an exclusive create, written and synced; a reader may see a partial marker
  only while setup runs, and the guard refuses a garbled one. A setup that
  stopped after the marker (or after `commits.db` and `_blobs/`) leaves a
  fresh skeleton with no commits, which a re-run of setup completes.

**Joining a v3 datastore.** Setup runs in one checkout. A teammate's checkout
joins when it pulls the committed `.swamp.yaml` that says `format: 3`, and it
never runs setup. Its `.swamp/` may still hold v2 records, so the first v3
open of a checkout runs setup's records check (swamp-club#3690).
`assertV3CheckoutJoinable` (`src/infrastructure/datastore_v3/v3_checkout_join.ts`)
uses the same rule as setup (`hasDatastoreRecords` in
`src/infrastructure/persistence/datastore_records.ts`): it checks the datastore
directories of `.swamp/` and of `.swamp/<namespace>`, and leaves out the stream
directories, the always-local ones and the v2 catalog. It also leaves out the
files a joining checkout keeps as its own (`isJoinOwnFile`): those a v3
checkout keeps as its own (`isCheckoutLocalKey`: pulled extension sources
under managedConfig, atomic-write temporary files, `.lock` files, run
indexes, auto-definition creation locks, and run logs), which v3
setup's check skips too, and the managedConfig lockfile
`.swamp/config/upstream_extensions.json` (swamp-club#3696). On a fresh
checkout of an extension datastore, the datastore extension is auto-installed
before the check runs, and under managedConfig that install writes the
lockfile. swamp regenerates the lockfile, and the datastore holds its
committed copy, so it is never a record to refuse or move aside. Crash
recovery's own-file rule (`isCheckoutLocalKey`) does not include it: on v3
the lockfile is a committed config-tier record, and recovery must still be
able to remove an uncommitted copy.

- **When it runs.** A first open is one with no read-model state
  (`.swamp/_read_model_v3/_read_model_v3.db`). The read model creates that
  file when it opens, before it materialises anything, so a checkout another
  process is already joining is never mistaken for one holding records. Once
  the state exists, the check is one stat and never walks the checkout.
  State deleted by hand counts as a first open.
- **Where it runs.** `resolveDatastoreForRepo` calls it right after the
  format guard, before any lease, copy restore, catch-up or write.
  `holdV3Writer` and `v3RepositoryFactoryConfig` call it as well, so an
  opener that skips `resolveDatastoreForRepo` is still refused. Filesystem
  and bucket v3 share this path.
- **The refusal.** A checkout holding records is refused with
  `V3CheckoutHoldsRecordsError` (`v3_checkout_holds_records`), and nothing is
  written in the checkout or the datastore. The message names the record
  directories, says a v3 datastore starts empty, and gives the way out.
  Opening anyway would replay commits over the checkout's files and leave
  files no commit owns. Version listing and allocation read version
  directories on disk, so the checkouts would diverge for good.
- **The repair.** `swamp doctor datastores --repair` previews, and `-y` moves
  each record file into `.swamp/pre-v3-records/<UTC stamp>-<suffix>/`, keeping
  its path relative to `.swamp/`. The checkout's own files stay where they
  are. The repair then removes the directories the move emptied, because
  version listing reads version directories on disk. The stamp has no
  character Windows refuses in a path, and the suffix keeps runs apart. It
  also removes the v2 catalog. The next command catches up from the datastore.
  `pre-v3-records` is not a datastore directory, so the read model never
  writes or removes a file there. This is not the swamp-club#3617 `at-risk/`
  directory: at-risk copies are tracked rows retried against the datastore's
  chunks. The moved records are not in the v3 datastore: bringing them in
  needs migrating records to v3 (Phase 6). For every other v3 case, `--repair`
  stays refused.
- **Known limit.** A checkout that already has v3 state, is switched back to
  a v2 `.swamp.yaml`, writes records, and then returns to v3 is not checked
  again. The check is for the first open only, so that later opens cost
  nothing. Like setup, it checks the default datastore directories, whatever
  the config's `directories` or `exclude` say.

**The marker decides the engine.** `ensureSupportedDatastoreFormat` returns
the engine (`DatastoreEngine`, `v2` or `v3`) and caches it per config object
(`checkedDatastoreEngine`). This binary reads formats 2 and 3 on every
datastore (`supportedDatastoreFormatsFor`); an extension datastore whose
marker says 3 also needs a provider that can host v3 (`assertV3Hosting`), and
a binary that reads only format 2 refuses a v3 datastore. The `format` key records what setup chose; a config
whose key disagrees with the marker (or asks for 3 where no marker can be
read) is refused with `DatastoreFormatMismatchError`. A filesystem marker
that exists but cannot be read is refused
(`UnreadableDatastoreFormatMarkerError`): it could name v3. An unchecked
filesystem
config (a resolver built straight from `.swamp.yaml`) reads its marker
synchronously (`datastoreEngineOf`), so no code resolves a v3 datastore's
paths as v2. `integration/datastore_write_seams_rules_test.ts` pins every read
of the engine.

**Where records live.** A v3 datastore path holds only the marker,
`commits.db`, `_blobs/` and `_control/` (and the v2 global and per-behavior lock
files, which still order processes). Each checkout materialises records in
its own `.swamp/` (solo) or `.swamp/<namespace>`: `DefaultDatastorePathResolver`
on a v3 engine resolves every datastore directory there. The writer's
repositories write those files as they stage the change, and another
checkout's read model writes the same bytes when it catches up. The catalog is
the read model's `_catalog_v3.db`: `catalogDbPath` returns it on v3, so every
direct `createCatalogStore` caller reads it, the query service never backfills
it from disk, and repositories still write through to it, so an operation
reads what it saved before its root commits.

**One commit section at a time.** The writer lease (`v3_writer_lock.ts`, over
`writer_lease.ts`; see **v3 writer lease**) admits one holder at a time, and
within a process it is reference-counted across that process's roots and
sections. It replaced Phase 3's `FileLock` at `<datastore>/_control/writer.lock`
(swamp-club#3359). Another process that cannot take it within
`SWAMP_LOCK_TIMEOUT_MS` is refused with `V3WriterBusyError`, which names the
holder and, when that is serve, says to run the command through serve
(`--server <url>`). So a CLI write against a repository whose serve is running
is refused on v3, unlike v2. A local filesystem writer's first section does not
wait that long for serve: after `SERVE_HELD_GRACE_MS` (2 s) it is refused as
soon as it has seen serve renew the lease, which serve does every 5 s. A renewal
is the proof that serve stays, on this host or another; a serve that crashed or
was stopped never renews, so its lease is waited for and taken over as before.
Later sections keep the whole wait, since refusing one drops work the command
has done, and so does a command with `SWAMP_LOCK_TIMEOUT_MS` set. A command that
queues for the whole-command hold, as on a bucket, is refused in the same way:
2 to 20 s after it began to wait, since it has to see a renewal. A serve that
drains after a stop still renews, so a command queued behind it is refused too
and has to be run again. A serve that starts is never refused early, since it
waits for the one it replaces. An unqueued
wait logs who it waits for after 1 s, then every 10 s. How long a writer holds
the lease depends on who it is:

- *A local filesystem writer holds it only to commit.* A writing CLI command
  (`requireInitializedRepo`, `requireInitializedRepoUnlocked`) on a
  filesystem v3 datastore does not hold the lease across the command. Its
  per-behavior and global locks are file locks at the shared datastore path,
  so they already
  order every writer of that datastore, in every checkout, as on v2; the
  lease only has to serialise appends. Each commit-log append runs in a
  **commit section**: take the lease, check the datastore's owner, read the
  fence (the unit stamps the fence the section holds, not one it captured
  when it opened), prepare the commit in the outbox, append, settle and apply
  it to the read model, release. Staging (chunks stored, files written into
  the checkout) happens outside the lease, so a slow method or a slow step
  holds no lease and an unrelated command commits between its sections.
  Lock order is the behavior and global locks, then the lease; nothing waits
  on a behavior or global lock inside a section, so the two cannot deadlock.
  Concurrent sections of one process join one hold, and its renewal runs only
  while a section is open. A parent and the child process it runs need no
  lease hand-off: the parent holds no lease while the child runs, and the
  child joins the parent's behavior locks as before
  (`SWAMP_LOCK_HOLDER_TOKENS`).
- *Everyone else keeps the whole-command hold.* Serve holds the lease from
  start-up to shutdown. A writer of a bucket datastore (S3, GCS), a
  replicating copy, a team follower, a serve-upstream copy and a claim of the
  datastore join the hold before they take any other lock and keep it until
  teardown, as before. A bucket datastore's per-behavior locks live under
  each machine's local root, so they order only that machine's processes;
  only the lease spans machines, and it must therefore cover the whole
  command. Concurrent writers of a bucket datastore go through serve.

The first section of a process recovers what an interrupted writer left (the
outbox, then the checkout; see **Interrupted runs**) and writes this process's
writer marker before anything is staged. A live writer of a swamp from before
the lease (Phase 3's lock) refuses a sectioned writer outright.

**Clean release.** A section releases the lease *clean* only when the outbox
holds no unsettled entry once its commit is settled or discarded; a section
that throws, or leaves an entry, releases it unclean, and so does a joined
hold one of whose sections did. The release record carries the flag
(`released-<n>` with `clean`), and a release from a swamp before it, a forced
release, an expiry or a crash counts as unclean. A take after a clean release
runs no outbox recovery, since the outbox has nothing of its predecessor's to
land; a take after an unclean, expired or forced one recovers the outbox as
before (**v3 commit outbox**). This keeps recovery off the per-commit path
without leaving a dead section's entry unrecovered.

**Teardown section.** A sectioned writer's teardown work that needs the lease
(compaction, the recovery of work the command dropped) runs in one more
section. It waits for the lease, up to the lock timeout, only when this
process dropped work to recover; otherwise it only tries the lease to
compact, and skips compaction when another writer holds it, since that
writer's exit compacts as well. Dropped work the busy lease kept it from
recovering stays for the next command (**Dropped work**).

**Catch-up under a lock.** Between this writer's sections other processes
commit. A local writer therefore catches up once it holds a lock, before the
work under that lock reads anything: a behavior lock catches up that
behavior's partition (a lock named for a behavior rather than its id guards
no partition and catches nothing up), and the workflow run lock and the
datastore's global lock catch the checkout up, so a read-modify-write under
any of them (a run's resume and cancel, a structural command) sees every
commit made before the lock was granted.

**Commit before release** (swamp-club#6300)**.** That catch-up is only as good
as what the last holder committed, and a workflow run's checkpoints are paced
(**Unit of work**, decision 6). So a step's writes are committed before its
behavior's lock goes, on the CLI (`commitsInSections`) as on serve
(`commitBeforeRelease`) and under a lease. Without it the next holder could
read an older latest, two checkouts could allocate one version, and commits
could land out of version order.

- *The lock outlives a commit that fails.* The step's checkpoint is judged on
  its own behavior's partition only (`settlementOf`). While the root still
  holds changes of it, the lock is kept, renewed, and released by the root
  once they are committed or dropped, at the latest when it ends. The run's
  later checkpoints retry them, and so does a step of the same run waiting for
  that lock. Other runs of the behavior wait, up to their lock timeout.
- *A refusal fails the step*, since its writes are dropped, and frees the lock.
- *A nested run's commit carries its caller's writes.* A checkpoint commits
  everything the root has staged, so it includes what the calling method and
  sibling steps have written so far.
- *A late save never lowers latest.* A write that takes no behavior lock (a
  read method's) can still commit after a newer version. Its `data.save` or
  `data.append` then lands without its latest marker when the partition holds
  a greater live version. Removals and renames lower the marker on purpose and
  pass, and a migration carries v2's markers unchanged.

**Checkout protection.** A writer's files in its checkout are newer than its
last commit, so a catch-up in that checkout must not replay older commits over
them. A whole-command hold records which checkout it writes
(`_control/writer.checkout.json`), with its process identity and its fence; a
reader in that same checkout does not catch up while that writer runs. The
sidecar is written when a hold takes its fence (the first hold, and serve's
retake of a lost one), never by a join for the same checkout, and removed at
close only while it still names this process's fence. It protects its writer
while the sidecar's fence is the lease's highest (a force-released one
included, since `commits.db` takes the released holder's commits until a new
writer raises its fence), judged by **Writer liveness** below: a writer judged
gone writes nothing, whatever its TTL says; one judged alive is protected
whatever its TTL says; one this process cannot judge is protected until a
higher fence fences it. A sectioned writer, which holds the lease only
briefly, writes no sidecar and does not stop a catch-up in its checkout.
It is protected by its own marker and touched-scope journal instead (see
**Interrupted runs**): a catch-up materialises every committed change except
the files and catalog rows under a scope a live other writer has journaled,
whose read-model index it still updates. That writer's own commit, or its
recovery if it dies, settles those files. Its behavior locks guarantee that
only it writes under its behaviors, so a skipped key is its own.

One checkout shared by concurrent writers in different containers, pid
namespaces or hosts is not supported without serve. A writer cannot judge
whether a marker from another namespace or host names a live process, so
recovery judges it by the lease alone, and with sections the lease is free
between a live writer's commits: such a recovery may repair a live writer's
journaled scopes. Writers in separate checkouts of one filesystem datastore
are unaffected; for writers sharing one checkout across namespaces or hosts,
run swamp serve and send their commands through it.

`swamp datastore lock
status|release --force` act on the writer lease on v3, and on Phase 3's lock
while a swamp from before the lease still holds it. Read-only commands take
the lease only to recover a checkout whose writer ended without tearing down,
without waiting, and release it before they read (see **Interrupted runs**);
a root that stages nothing (a dry-run `data gc`) commits nothing and needs no
lease. A read-only context stages nothing: any change
staged through it is refused (`ReadOnlyV3WriteError`), so a read-only command
that writes fails in tests rather than committing without the lock.

**Process runtime.** "Per process" above means per `ProcessRuntime`
(`src/infrastructure/runtime/process_runtime.ts`). The writer holds, open
handles and replications, serve's holds and team registrations, the own-lock
gate, the Litestream replicator, serve lock clients, sync entries, the
serve-upstream bindings and the command stop signal are kept in runtime slots
(`processRuntimeSlot`), not module variables. Production has one runtime, the
process's own, so nothing changes there. A test plays a second process in the
same isolate by running it in another runtime (`integration/process_host.ts`):
its holds contend with the test's instead of joining them. The current runtime
is found through `AsyncLocalStorage`, so whatever a runtime starts carries it,
timers included. `runOutsideAmbientContext`, which drops a run's stores, keeps
the runtime (a store registered with `keepAcrossAmbientReset`). Three entry
points carry no async context and re-enter their runtime themselves: serve's
HTTP handler (`unscopedHttpHandler`, with the stores it was built in), a hold's
renewal timer (each hold keeps its runtime's state), and a signal listener
(`registerShutdownHandler`, for every handler it registers). Workers remain only
where a thread must block (`Atomics.wait` to freeze a node, SQLite's busy wait)
or a module graph must load afresh (the command routes test).

**Wiring.** One module outside the v3 directories opens a v3 datastore for a
repository context: `v3_repo_context.ts`. It opens one handle per checkout and
datastore per process (`openV3Datastore`: commit store, chunk store, read
model, catalog), catches the read model up whenever a context opens, and
`closeV3Datastores` closes it at CLI teardown and after serve stops. The
handle owns the catalog: serve leaves it open on v3 (`closeServeCatalog`), since
the teardown still writes to it before closing it.

- `createRepositoryContext` takes a `commitLog` factory on v3. It gives the
  context a hook of its own, marks it `requireUnit` before any repository can
  write, and binds the context's `CommitLogEngine` to that hook
  (`bindCommitLogEngine`). A hook is never shared between contexts.
- `runInRootUnitOfWork` and `repoUnitOfWorkFactory` find the engine through
  the context or its hook, so every CLI command, serve handler and serve
  background root that already opens a root (including the ones that hold
  only `{ markDirty }`) opens a commit-log root on v3. The root's flush still
  runs once the root has ended: on a filesystem datastore it releases the
  command's locks. A root nested in another with its own push or checkpoint is
  refused, as on v2.
- A repository built without a hook marks nothing on v2. On v3 its typed
  changes stage into the innermost open commit-log unit around the call, even
  under a use case's unbound unit, and an untyped change there is refused. The
  write-route recorder found about fifteen such writers (definition, workflow
  and vault use cases that build their own repositories, local workflow
  cancel, the orphaned-run reaper, serve's `data.delete`); this one rule covers
  them all, and v2 is untouched because no commit-log unit exists there.
- A v3 root commits when its v2 root would push: on every outcome, or only
  when the operation resolved under `pushWhen: "completed"`. A use case's
  unit commits once its stream yields an outcome, a reported `error`
  included: a failed method run reports one, and its record is what v2
  publishes too. It abandons on a throw or a stop before any outcome. This
  changes decision 5's ending of #3257, which abandoned on a reported
  `error`, so a failed run's records reach the commit log as v2 publishes
  them. A use case that reaches an outcome before its stream reports it
  calls `markOutcomeReported()`, which the v3 unit counts as one: a method
  run cancelled by its signal saves its `cancelled` record and marks the
  outcome, so its record and the outputs it wrote commit (swamp-club#3299).
  It then yields a `cancelled` event, so the CLI and serve report the
  cancellation and the command exits 1 (swamp-club#3317). Every root settles
  refusals with `reconcileRefusedRuns`;
  only a root holding a run record has anything to reconcile.
- The managed extension lockfile is committed as a typed `lockfile.write` put
  in `config--lockfile--upstream_extensions` at its transaction root's
  checkpoint (`v3_lockfile_sync.ts`), in the CLI and serve, under the global
  lock as on v2. When serve refuses it as `forbidden`, the root discards the
  staged put rather than sending it again at its end, and the transaction drops
  the change. Managed config whose `directories` or `exclude` leave
  `config` out is refused when a context opens: nothing in it would be
  committed.

**No v2 sync on v3.** A filesystem datastore has no sync service, so none of
v2's sync machinery runs: no pull or push at the locks, no sync gate, no access,
runtime or config pull in serve, no lazy hydration. `datastore sync`,
`datastore catalog pull` and `datastore migrate-index` refuse a filesystem
datastore already, and every v3 datastore on a bucket too. On v3, `datastore namespace set|unset|migrate` refuse
too: moving existing records, or a checkout, between namespaces is Phase 6.
A namespace is chosen by running `namespace set` before `setup filesystem
--format 3`, which needs no `--skip-migration` (swamp-club#3301), or before
`setup extension <type> --format 3` on a bucket; the refusal names the
repository's own setup command (swamp-club#3644).
`datastore config migrate` has a v3 form of its own (below).

**Managed config on v3** (swamp-club#3300). With managedConfig on, behavior
definitions, workflows and vault configs are read from the config tier, so a
repo that turns it on must commit the config it already has, or that config
disappears from view (the default vault `repo init` writes among it).
`v3_config_adoption.ts` reads the repo-local `models/`, `workflows/` and
`vaults/` trees and commits each file into its managed-config partition as
`definition.create`, expecting its key absent, through
`definitionSaveBatches` with no priors. The file lands at the same relative
path under the config base, so a later save of it stages the same key.

- **The commit log is the migration record.** v2's sentinel file has no v3
  intent. A name is adopted only while no commit of its partition changes
  its definition (`definition.create`, `.edit`, `.delete`, `.rename-to` or
  `.rename-from`, `changesDefinition` in `intent.ts`). The evaluated workflow
  a run stages into the workflow's partition (`evaluated-workflow.*`) is not
  the definition, so a workflow that ran before the migration is still
  adopted (swamp-club#3760; before that fix, any commit counted and such a
  workflow was skipped as `name-committed`). Adoption reads the partition's
  commits in seq order and stops at the first definition change. So a re-run
  adopts nothing, a name deleted from the tier after adoption is never
  brought back, and a name another checkout committed is never overwritten.
  A partition whose history was compacted is never adopted: the compacted
  base keeps only live records, so a deleted definition's tombstone may be
  gone. When the commits left after the compaction, or a live record under
  `config/` (read after a read-model catch-up), show a definition, the name
  is `name-committed`; otherwise it is skipped as `history-compacted`, whose
  warning says swamp cannot tell a deleted definition from one never
  committed and names the way out (recreate it from the file with
  `<kind> create` then `<kind> edit`, or restore it from git). A repo
  migrated by an affected version recovers by running `datastore config
  migrate` again, since v3 adoption never moves or deletes the repo-local
  files, unless the partition was compacted first.
  A file with a config-tier copy at its path is skipped before it is parsed
  or the commit log read, whatever bytes an edit has since given that copy,
  so a repo adopted long ago pays one `lstat` per file.
- **A name serve does not show the member is left out** (`not-shown`,
  swamp-club#6579). A checkout written through serve asks serve for the
  partition before it commits a file into it, one request per file without a
  tier copy. A `404` may hide a definition the team already has, so nothing is
  sent. Writing commands say nothing of it; `datastore status` lists the file
  (`configNotShown`) with the grant that would show the name.
  With serve unreachable the question goes unanswered: the command goes offline
  by the hold's rule, and adoption is left to a later one.
- **Files follow the commit.** Adoption stages its puts in a root of its own
  and writes the config-tier files only once that root has committed, so a
  tier copy always means a committed name (a copy placed there by hand
  aside). When the commit fails, nothing is written, a re-run adopts again,
  and any partition that did commit reaches the checkout at its next
  catch-up, as another checkout's commits do (for serve, at its next
  start).
- **A held name leaves only its own file out** (swamp-club#6580). A file whose
  name another behavior already has is skipped as `name-held`, when the plan
  finds it and when another checkout takes the name before the commit. The rest
  is adopted, and `config migrate` still exits 0. The report names the holder
  only when this checkout's own copy shows it, and says how to take the name
  over. An ordinary command warns when the set of such files changes
  (`.swamp/held-config-names.json` keeps the last one), not each time. Any other
  refusal still stops adoption with no tier copy written.
- **Stale writes are refused.** A checkout whose view of the commit log is
  stale creates a key that exists, and its `absent` precondition refuses the
  commit (`ConfigAdoptionRefusedError`, a `UserError` saying to run the
  command again). The single writer lock already rules this out within one
  datastore today; the precondition is what holds once there are more
  writers.
- **Only regular files are read.** Symlinks in the repo's trees, a tree's
  root included, are neither read nor followed, so a repo-controlled link never commits bytes from
  outside the repo, and every target is checked to stay in the config base.
  Secrets are never read: only vault configs are committed.
- **The extension lockfile moves too.** Turning managedConfig on moves the
  lockfile from the repo's extension models directory to the config tier, so
  adoption commits the repo's own lockfile into the lockfile partition (a
  `lockfile.write` put, as `v3_lockfile_sync.ts` stages) while that partition
  has no commit, and writes it to `upstream_extensions.json` in the tier after
  the commit. With it, `.swamp/pulled-extensions` is copied into the managed
  root `.swamp/config/pulled-extensions` in this checkout only: pulled sources
  have no v3 intent, as after an `extension pull` on v3.
- **`datastore config migrate` on v3** runs adoption, then sets
  `managedConfig: true`. It confirms each config-tier copy against the commit
  log instead of trusting it, so a copy the log never held (left by an
  earlier setup, or placed by hand) does not stop its name being committed.
  Its JSON keeps the v2 shape (`copiedLockfile`, `copiedPulledExtensions`;
  `pushed` is false) and adds `committed` and `skipped`: files declaring no
  name, a name an earlier file of their kind declares, a path no record key
  can name, a file or directory that could not be read, a name the commit
  log already holds a definition of, with no tier copy at the file's path
  (another checkout's definition of it, or one renamed or deleted since), or
  a name whose compacted history shows no definition (`history-compacted`).
- **managedConfig set by hand** in `.swamp.yaml` adopts on the first writing
  command: `requireInitializedRepo` and `requireInitializedRepoUnlocked` run
  adoption in a root of their own, with no flush (on v3 a root's flush
  releases the command's locks), before the command's own root. Adopt rather
  than refuse, because the user asked to keep what they have, and the hand
  path and `config migrate` then share one implementation. Anything that
  stops adoption there (a refusal, an unreadable file) is a warning and the
  command goes on; `config migrate` surfaces the cause. A read-only context
  cannot commit, so it warns that the config is not in the tier yet, and
  never fails the command over that check. Serve opens its context once, so a
  by-hand change made while serve runs is adopted at its next start (a CLI
  write is refused while serve holds the writer lock anyway).

**Tier rules.** A record key outside the repository's configured `directories`
or matching its `exclude` stays in the checkout and is never committed: the
commit-log unit drops it when it is staged (`datastoreKeyFilter`), as v2 never
syncs it. The read model never writes another checkout's commit of the solo
namespace or this checkout's own namespace onto such a key, and refuses to
open a checkout whose `directories` or `exclude` changed since it was
projected ("What is never projected" and "The checkout filter is fixed" under
"v3 read model", swamp-club#3691).

**Reading another namespace** (swamp-club#3691). A row of another namespace
must be read from that namespace's cache root, never from the reader's own
layout, which can hold the reader's own item at the same path. On v3
`v3RepositoryFactoryConfig` supplies a local `ForeignContentFetcher`
(`v3ForeignContentFetcher`, `v3_foreign_content.ts`) in the existing
`fetchForeignContent` slot, so no interface changes; the context builders
spread the v3 config after the v2 sync service's fetcher, so it replaces it.
It reads `relPath` under `v3CacheRoot(repo, namespace)` and is marked
`readsSoloNamespace`: in a namespaced checkout a solo row is another
namespace's (`isForeignNamespace` in `repositories.ts`), while on v2 a solo
row in a namespaced repo is still its own, written before it set a
namespace. The fetcher reads nothing for a reserved or unsafe namespace, a
key the key guard refuses, a solo or own-namespace key the checkout's filter
keeps local, a path with an unsafe segment, or one whose real path leaves the
cache root. It consults `unreadableContent` first, so a record the read model
could not materialise fails the read with its code
(`datastore_v3_record_unreadable`) instead of reading as empty; the query
service rethrows that error rather than logging it at debug level.

- `fromRow` never reads the reader's own path for a foreign row: its bytes are
  left empty, and the async `hydrateForeignRecord` fills them through the
  fetcher (`data.latest`, `getLatestRecord`, queries, CEL in workflow runs).
- `data query --select content` reads a foreign row's body through the
  fetcher only when it is the v3 one (`readsSoloNamespace`); on v2 such a row
  still projects `null` content, since the sync fetcher would download it.

**Chunk GC and compaction.** `swamp datastore gc` sweeps the namespace's
unreferenced chunks with the default grace period under the writer lock; on a
v2 datastore it reports that chunk GC applies only to v3. A writing CLI
command compacts by `DEFAULT_COMPACTION_POLICY` at teardown, while it still
holds the lock. Serve, which holds the lock for its lifetime so the CLI's
`datastore gc` cannot run beside it, compacts and then sweeps chunks every
hour (`V3MaintenanceTimer`). A team follower's timer does neither: it only
syncs the files its read model wrote. `datastore status` reports the format
and the commit log (commits stored, compacted through, and the head cursor:
the larger of the compaction point and the commits table's `sqlite_sequence`,
which outlives a truncation, so it never decreases within one store file; only
a restore that installs a replica's file can lower it). `datastore log` lists
commits as `CommitLogEntry` values (`commit_log_entry.ts`: cursor, time,
principal, writer host, partition kind, `commitEffectOf` effect, subject, at
most 20 keys) from the storage `.swamp.yaml` names, never a serve-bound copy
(its serve-upstream entry does not apply; the repository context makes a bucket copy current first);
`--since` pages the change feed, the head is read after the page, and
a cursor below the compaction point is refused naming the point.
Control plane files are not commits and are not listed. Serve answers the
same query as `datastore.log` (admin on `access:*`; a follower forwards it to
the leader, whose log is whole), which `datastore log --server` sends; only the
flag routes it there. `doctor datastores`
checks a v3 checkout; its `--repair` is refused on v3 for now, since its
repairs are v2's and take no writer lock. The one v3 repair is restoring a
lost format marker, reached only after the format guard refused the
datastore ("Format Marker"). Its `v3_content` check (swamp-club#3617, CLI
and serve's admin handler; `v3_content_inspection.ts`) reads only
checkout-local state: `_read_model_v3.db` opened read-only (a missing file
or table reads as nothing), never `commits.db`. It reports unreadable records,
at-risk copies, and torn chunks: on a filesystem datastore, chunks the live
records name that are present at the wrong size. An absent chunk is not
reported, since a lagging checkout may still name one compaction released
and GC deleted. Each entry carries advice: for an at-risk copy, run a writing
command where the datastore accepts puts, or delete the at-risk directory to
discard the copies. The JSON key is `v3ContentFinding`. The checkout's view
may lag the datastore's. An inspection that throws (a read-only state
directory, where SQLite cannot create the WAL's shared-memory file) is a
failed `v3_content` check, "Could not inspect this v3 checkout's content",
while the other checks still report, so `doctor datastores` exits 1 in that
v3 checkout. Its `v3_kept_lineages` check (swamp-club#3801) lists, on every
run, the replication lineages collection keeps because they may hold commits
the current lineage lacks (JSON key `v3KeptLineagesFinding`), and fails while
any remain: chunk collection waits on them. `datastore-litestream.md`,
"Recovering kept replication lineages", is the manual way out.

**Run artifacts.** On v3 a data save reports its content's checksum, and the
`DataArtifactRef`s built from it record `sha256`. A streamed version reports
none and falls back to `resolveRunArtifact`'s run or time rule. `behavior output
data` and the run reads of `data get` and `data list` resolve a run's
artifacts through `resolveRunArtifact`, so a later re-save of the same version
is reported as no longer available. v2 records and outputs carry no `sha256`.

**Known limits.**

- A use case that throws, and a success-only root whose operation threw,
  commit nothing, but their repositories already wrote the writer's files and
  catalog rows. The command removes them before it exits, or leaves them to
  the next command (**Dropped work**, below). A write made outside every
  unit, which a v3 hook refuses after the file exists, and a version
  directory a save created before its first write failed, are not tracked;
  the first is a programming error, and the second, an empty directory no
  recovery removes, can make the next version skip one number.
- Run logs, the run index and the stream directories are the checkout's own;
  they are never committed.
- Serve's start-up migrations of legacy grant and token layouts move files on
  disk without committing them. A new v3 datastore has no legacy layout to
  migrate.
- A reader whose catch-up is already running when a writer starts in the
  same checkout can still replay a commit over a file the writer has just
  rewritten; the next write of that file restores it. The window is one
  catch-up long, on one host.

**Interrupted runs** (swamp-club#3299)**.** A run interrupted on v3 must
leave every checkout with the same records.

- *A catchable signal.* SIGINT or SIGTERM aborts the run's signal. A workflow
  run then yields `cancelled` and commits. A method run saves its
  `cancelled` record and marks its outcome (`markOutcomeReported()`, above),
  so its unit commits the record and the outputs written before the abort
  before teardown releases the writer lock. Serve's model cancel and its
  shutdown drain abort the same way. A method that ignores its signal is not
  interrupted: the run finishes and commits as usual. A CLI run command's
  signal also aborts its read-model catch-ups (`commandStopSignal`,
  swamp-club#4512). They stop at the next commit and keep what they applied,
  so the next command carries on from the cursor; a recovery stops the same
  way and the next command resumes it. Commits being sent, the catch-up of a
  write under way and a publish's catch-up keep the datastore's own signal,
  so a stopped run's work still lands. Serve and workers never abort a
  catch-up this way.
- *No teardown.* A SIGKILL, a crash, or a second signal (which exits at once
  with 130, `registerShutdownHandler`'s `forceExitOnRepeat`) ends the process
  with units that never commit, so the checkout keeps files and catalog rows
  no commit names. The first writing context of a process writes its own
  marker, `_read_model_v3/writers/<token>.json` (host, pid, the per-process
  writer token, and a start floored to the second less two seconds), and
  teardown removes it after every unit has ended, so a marker that outlives
  its process means the process ended without teardown. Since writers in one
  checkout now run side by side (**One commit section at a time**), there is
  one marker per writing process; the older single marker,
  `_read_model_v3/writer.json`, is still read, so a marker an older swamp left
  is judged and recovered by the same rules.
  A signal that arrives after a command disposed its shutdown handler, and
  the hook-mode and worker exec-dispatch paths, which skip teardown, take this
  path too. The marker is written durably (swamp-club#3617: file and
  directory synced, about one of each per writing command). A marker a crash
  left unreadable (truncated, empty, not a marker) is recovered as a writer
  that cannot be judged, from the file's mtime less the same two seconds (0
  when it has none), and is never written over before that recovery. With no
  mtime the recovery sweeps from the epoch: every unowned file in the
  materialised directories is removed, not only recent ones. It runs only
  under the lease, as for any writer that cannot be judged.
- *Recovery commits what was finished and removes the rest.* A data write
  whose `await` returned may have been read by another process of the
  checkout, so its version is never taken back or its number given to other
  content. As a unit stages a version it has finished writing, it records the
  version in `catalog_finished_writes`, beside `catalog_touched`. The row is
  written with `synchronous=OFF`: a killed process loses none, and a power cut
  can only leave recovery to remove the version. Commits keep their number and
  their timing. After the outbox recovery and before anything is removed, a
  recovery that holds the lease commits the dead writer's recorded versions
  (`finished_write_recovery.ts`), one commit per data name, so a refusal takes
  no other name with it. Their definition needs nothing here: a new
  auto-definition committed before them. It leaves out a version at or below
  the committed high-water mark (it was committed at a checkpoint, and may
  have been deleted since, or its number was taken) and one whose files are
  gone or do not match their metadata. It takes each behavior's own lock
  first, on a serve member
  the lease at serve, so it neither takes a number a live run has picked nor
  is refused under the dead command's lease. A lock that is held defers the
  whole marker to a later command. A read-only command does this too, when the
  lease is free: it never waits for it. On a replicated datastore it makes its
  copy current under the lease, starts replication, commits, and confirms the
  replica, all within one sync deadline, and gives the lease back before the
  command reads (`landFinishedOnReplica`). The recorded versions and the dead
  writer's marker go only once the replica confirmed, so a read that is cut
  off, or refused by the storage, leaves both for the next command, which
  confirms again even when nothing is left to commit. If another checkout
  writes before that, its restore can drop the unconfirmed commit, as for any
  writer. The first confirm after such a write carries the whole copy. A
  read-only command commits nothing on a serve member, where it would commit
  under its reader's own token, on a node of a serve team, where taking the
  lease would move the lead, or on a claimed datastore: there the files, which
  this checkout still reads, wait for the next writing command.
  Everything else an unfinished run left is removed, so the checkouts agree
  without the user doing anything: a delete or rename no commit names is
  undone, and so is an append to a version already committed. A rename undone
  this way takes with it a version that was never committed under either name.
  A serve that restarts as a follower removes its killed predecessor's
  finished versions too: it may commit nothing, and the leader may have used
  their numbers since. A workflow run is kept all the same
  (swamp-club#3587): it checkpoints as it saves its record (decision 6 of
  "v3 domain model"), so its record and its completed steps' data are
  committed within about two seconds of each save, and the replay puts
  them back. The run
  comes back at its last checkpoint, `running`, with the step that was
  running still `running`; of what it wrote after that checkpoint, only the
  data versions it finished are kept. `workflow recover`, `run doctor --fix` and serve's boot reaper
  then settle it from the run tracker as on v2, and commit the
  `interrupted` record, so every checkout sees it. A run whose last save
  no checkpoint committed, because the root failed to commit at the end,
  has its tracker row put back to `running` by its owner
  (`restoreUncommittedRuns`), so the same settling finds it once the owner
  is gone. The next command in that checkout recovers when the
  marker names a writer judged gone by **Writer liveness** (absent, a zombie,
  started at another time than the marker says, or this process's own pid
  under another token, as a restarted container's predecessor does), or a
  writer this process cannot judge (another host, pid namespace or boot, or
  a marker from before swamp-club#3564) once the lease is free, expired, or
  held by this process: a whole-command writer writes only while it holds
  the lease. A sectioned writer stages between its sections, so this rule
  cannot protect one in another namespace or on another host, which is why
  such a shared checkout needs serve (**One commit section at a time**). A
  team follower recovers before it follows when the marker names a process
  this host judges gone, its own killed predecessor
  (`recoverOwnPredecessor`): only serve writes a claimed checkout and that
  writer cannot return, so the leader's lease is not needed, and a takeover
  then never waits for the replay (swamp-club#4559); any other marker waits
  for the lease, taken when the node leads. Every recovery of a checkout
  holds its local recovery lock (`recovery.lock` beside the read model's
  state), taken before the read model's own, and reads the marker again once
  it holds it, so a boot recovery and a writer's never run together. The
  node is not ready while it recovers: the recovery runs before serve
  listens. A writing command recovers under
  the writer lock it has just taken; a read-only command takes the lock
  without waiting (`tryAcquireV3WriterLock`)
  and skips recovery when a live process holds it, whatever its TTL, or
  when the lease still keeps writers out; while it recovers it holds the
  lock, so a writer that starts then waits for the replay, and a stalled
  writer the recovery takes over is fenced before any file is touched.

  **A recovery is targeted where it can be (swamp-club#4581).** An
  interrupted writer's recovery and a dropped unit's recovery
  (`recoverDroppedWork`, run in the same command's teardown) rebuild only the
  data names the work could have touched; serve's boot recovery of a killed
  predecessor takes the same path. The two reasons a targeted recovery was
  withdrawn on swamp-club#4512 are answered:
  - **A name's catalog rows depend on its whole op history** (a `data.gc`
    expiry drops rows its live versions still hold). Each touched name is
    re-projected from its partition's compacted base plus the partition's
    later commits (`catalogActionsForNames`, beside `projectCatalog`), which
    is the same action stream a full rebuild applies to that name; the
    replay's live versions must equal the state's `data_versions` or the
    recovery falls back. Only the partition's commits with an op on a touched
    name are held for the replay (swamp-club#4677), and the catalog takes the
    replay through `reconcileNames`: the same writer code runs into an
    in-memory scratch catalog seeded with the rows the clear would keep, and
    only the rows and forwards that differ are written. Two indexes on
    (name, flag, version) let clearing an earlier version's latest flags seek
    the flagged rows, so replaying a name's history is linear in its versions
    rather than quadratic, in a recovery and in a full replay alike.
  - **A dead writer may leave catalog rows for uncommitted data.** SQLite
    triggers on `catalog` and `catalog_renames` record every name any
    writer changes in `catalog_dirty`; the read model's own committed applies
    skip them, and never clear a name a writer left dirty. A root unit that
    ends with every commit it sent landed, none dropped and none queued
    offline releases its names (swamp-club#4677): on a replicating
    datastore once the replica's published mark covers its commits, else at
    once. A name stays dirty while a pin or another unit's touched scope
    holds it. A clean teardown is the backstop: it forgets the dirty names
    except those of outbox entries not yet landed, which stay pinned until a
    later teardown finds them landed, and keeps the touched scopes of those
    entries' units: a refused or abandoned entry's rows are rebuilt by the
    next recovery.
  - **A dead writer's files are where it said it would write**
    (swamp-club#4677). Every write into a checkout but the two below signals its
    path before it begins, and the unit records that path's record key in
    `catalog_touched`, in the catalog database, through its own connection with
    `synchronous=FULL`, so no file it signalled is on disk without its scope,
    even after an OS crash. A data save records the name's directory before it
    allocates a version (the mkdir picks it), which also covers the version it
    creates; a removal of a name's whole directory records a deep scope
    (`<name>/**`), walked through every version, since a removal cut short can
    leave any version partly gone. A removal of a file that is already absent
    signals nothing (`removeSignalled`), so a v2 push is never told of a path
    nothing removed. A unit's scopes go with its release. A staged key no scope
    covers, or a bulk change, records the whole checkout instead, so a missed
    signal costs a walk, never a miss. A scope by `appendNow`'s own outbox entry
    is not kept by teardown; its names stay pinned, and a dirty name with no
    scope is checked as a name scope. Two writes signal nothing: a step start,
    which its caller commits on its own outside the unit, and the files config
    adoption writes after its commit; a stray one either leaves is outside every
    scope and stays, where the whole-checkout walk removed it once newer than
    the marker.

  Files are not re-projected per partition: which commit a file shows is
  decided across partitions by feed position. They are put back from the
  read model's state, which only commits build (`#restoreFiles`; content of a
  compacted commit is read from its base record, checked by hash).

  The touched names are the dirty names, the names of dropped directories, the
  names of touched scopes, and the names of unowned, changed or missing keys
  found by one walk (`#scanSince`). When the interrupted writer's marker says it
  records its writes (`journal`, which an older swamp's marker lacks; a dropped
  unit is this process's own), touched tracking started before the marker's
  start, and no scope is the whole checkout, the walk covers only the touched
  scopes, the dropped directories and each dirty name or name under a touched
  scope: a name scope is one listing of the name's directory, walking the
  version directories the state does not know, the latest version (an append
  writes it in place) and the files directly under the name, and taking the
  known versions it no longer lists as missing. Every key a commit decided under
  a walked scope is checked. Otherwise the walk covers every materialised file
  and every key a commit decided under a touched name is checked. A targeted
  recovery catches the feed up from its cursor and never loads the whole
  compacted base; it writes no rebuild marker, and each partition's names are
  cleared, re-projected and forgotten in one catalog batch, so a stopped one is
  simply run again.

  It falls back to the full rebuild below, naming the reason on the recover
  span (`swamp.datastore.v3.readmodel.recover.fallback`; the path is
  `targeted`, `full` or `resumed`): dirty tracking missing or installed after
  the marker's start (the first recovery after an upgrade), a rebuild already
  in progress, a view change or restore, the state reset in this section, the
  compaction point past the cursor, a touched scope over a quarter of the
  data names (judged on the dirty and dropped names before any walk, and
  again after it) or the owned files (`MAX_TARGETED_SHARE`, each above a
  floor), more commits of the touched names than a recovery holds in memory
  (`TARGETED_COMMITS_CEILING`), a base that moved while read, a seq
  or live-version mismatch, a file it cannot restore, or an admin merge or
  rename that kept file mtimes (`datastore namespace` sets
  `full_recovery_required`; a journal record that cannot be written sets it
  too). It repairs what changed since the marker's start plus every dirty
  name; an owned file outside those names rewritten with an old mtime is left
  as it is, which a full rebuild would fix, and with touched tracking so is
  an owned file outside every touched scope that something other than a swamp
  writer changed. A targeted recovery that finishes forgets the touched
  scopes it read; a full rebuild forgets them all.

  **Before replaying, recovery warms the files it will read at random
  (swamp-club#4899).** The history read and the re-projection walk the
  checkout's `commits.db`, the read-model state and the catalog B-tree by
  B-tree; on a cold page cache every page is a separate disk read, which on a
  558 MB datastore made both phases roughly twice their warm time. So whenever
  an interrupted writer is recovered (serve's boot after a crash, a follower's
  own predecessor, or a command after a crash), `prewarmForRecovery` first
  reads those files sequentially, in that order, in awaited 1 MiB chunks. It
  is bounded three ways: a byte budget of a quarter of the host's available
  memory (none at all when that cannot be read), stopping partway through a
  file once spent; a 10 s deadline; and the recovery's abort signal. Files are
  opened read-only, never locked, read only as far as their size when opened,
  and skipped when missing; any failure is logged at debug and recovery goes
  on. It never runs on a clean writer hold. Its span
  (`swamp.datastore.v3.recover.prewarm`) records the bytes read, files,
  budget, and whether the budget or the deadline stopped it.

  Opening the stores is traced too (`swamp.datastore.v3.open.commit_store`,
  `.catalog`, `.read_model`, and `swamp.datastore.v3.recover_and_mark` with
  its steps), because the open itself can be slow: the commit store's
  schema 13 → 14 migration adds a column to five STRICT base tables, and
  SQLite verifies a STRICT table's rows when a column is added. On a large
  cold store that check reads the base tables once, tens of seconds on the
  main thread, on the first open after upgrading past that migration.

  The full rebuild: under the read model's lock, recovery deletes the
  catalog rows of the data commits carry, keeping the rows of data the
  datastore's `directories` or `exclude` keep local, which no replay could
  rebuild, and keeping the catalog marked populated, so no reader backfills
  it from disk; it then resets
  the state, replays every commit, which puts back the committed version of
  any file the writer overwrote and keeps a file that already holds its
  committed bytes, read and compared, and access (swamp-club#3893: rewriting
  every file was most of a recovery's cost on a populated checkout; inline
  content is compared here, chunked content by the checkout-copy guard,
  which first
  stores again from the file any committed chunk it alone still holds whole,
  verifying right-size parts on filesystem storage), then removes each file in the materialised
  directories that no commit owns and that changed since the marker's start.
  It records that a rebuild is in progress once it has cleared and reset,
  so a rebuild a signal stopped resumes from its cursor on the next command
  instead of clearing again; the marker stays until a recovery finishes.
  Every step of a full rebuild keeps its place durably, so a rebuild longer
  than a command's time limit finishes across successive capped commands
  rather than starting again each time (swamp-club#5234):
  - the compacted base's staging keeps its base point and page cursor in
    the same transaction as each staged batch, and is redone only when the
    base point has changed;
  - base removals, writes, files owed lazily and files that cannot be read are
    marked done for the base point and this boot (an earlier boot's unsynced
    work is redone), each owed file's debt and each unreadable file's record
    saved before its mark; a reset of the state drops an unreadable file's
    mark with its record; a killed command runs no
    cleanup, so marks are saved every second as well as every 256 files, and
    the base is fetched and written 1,000 files at a time;
  - the catalog keeps how many names it has applied, each group committed
    before its place, and a reset of the state drops that place with the
    catalog it cleared;
  - the sweep walks in name order, removes as it goes and keeps the last
    directory it finished once its removals are durable; whether a file is
    unowned turns on its own spellings alone, so the order changes nothing.

  The places live in state tables added by one migration (schema 13), so an
  older swamp refuses a migrated state with its usual "upgrade swamp", as for
  every state migration. The rebuild records why it began (the targeted
  recovery's fallback and its message), warns once with that reason, and
  keeps it across the commands that resume it. While it runs it logs each
  phase as it starts and how far it has got at most every 10 s.
  It says on stderr, in log mode and silenced by `-q`, that it is
  recovering work an interrupted command left in this checkout, so the
  seconds it takes on a populated checkout never look like a hang
  (swamp-club#3893). JSON mode writes nothing there, so a failing command's
  stderr stays one JSON document (swamp-club#3902).
  Never touched are the checkout's own files (`isCheckoutLocalKey`), each
  named exactly: an atomic write's temporary file (`.<uuid>.tmp`), a `.lock`
  file, a workflow's run index and its lock
  (`workflow-runs/<id>/.runs-index.json` and `.runs-index.lock`), the
  auto-definition creation locks (`auto-definitions/.auto-definition-create/`),
  macOS's `.DS_Store`, run logs, and pulled extension sources and their install staging under
  managed config (`config/pulled-extensions`); also files the datastore's
  `directories` or `exclude` keep local, checked as every replay checks them
  (`unprojectedReason`), and the stream directories. A dot at the start of a
  name does not make it the checkout's own: data names and method names may
  start with one (`.kubeconfig`, `.probe`), and those are committed records
  the sweep must reach (swamp-club#3736). The sweep looks each listed name up
  as listed and composed (NFC): HFS+ lists names decomposed while swamp
  commits them composed, so a committed file with a non-ASCII name is never
  taken for an unowned one. A file is kept when either spelling is owned,
  filtered out or the checkout's own; on a filesystem that keeps the two
  spellings apart, an unowned decomposed sibling of an owned composed name
  is therefore kept too, a stray file rather than a removed record. Stored
  keys are not normalised. The marker goes last, so a recovery cut short runs again in full.
  While a full replay runs, a process reading the catalog directly sees it
  empty or partial; that lasts one recovery, after a crash, and is the price
  of never backfilling it from disk. A targeted recovery swaps one
  partition's names at a time and never empties the catalog. A recovery that keeps failing (a file it
  cannot remove, say) fails each writing command with a `UserError` naming
  the marker, which a user deletes to keep the checkout's files as they are.
  A marker from another host, or one naming a process that is still
  running, is left in place; a writing command writes its own beside it.
  Serve keeps
  its marker when its shutdown drain leaves runs past the abort grace
  (`keepV3WriterMarkers`).
- *Recovery is per writer.* Each `catalog_touched` row carries the token of
  the writer that journaled it, so a unit's scopes are keyed by writer, unit,
  namespace and scope, and a clean teardown forgets only its own writer's
  rows. Under `recovery.lock`, recovery judges each marker by **Writer
  liveness** and repairs only the scopes of writers judged gone; the
  journaled scopes of a live writer, and of one it cannot judge, are kept
  and never restored over. While a live writer is in the checkout, recovery
  never runs the full rebuild or a whole-checkout walk, either of which
  would touch that writer's uncommitted files: where the targeted recovery
  would fall back to one (a dead marker with no journal, an older swamp's
  marker, a fallback reason below), it waits for the live writers to end
  and runs then. A read-only command that finds this leaves the recovery to
  a later command.
- *A writer that ended is not waited on, and its queued writes stay
  (swamp-club#5316).* A command that ends with writes queued offline keeps
  its touched scopes until its outbox entries land, and it has no marker any
  more. When recovery can read every outbox entry, it is handed every
  instance a marker names and the writes still pending: entries marked
  offline and not abandoned, last change per key in outbox order. A prepared
  entry is not pending: it may still drop until outbox recovery settles it,
  and a read-only command recovers before any outbox recovery runs. A row of
  an instance no marker names has ended and is never waited on; a row with
  no instance, or of an instance first seen after the markers were judged,
  is still taken as live, and a dead writer's own rows never are. Within the
  dead writer's scopes each key is judged in turn: one the read model
  applied is put back to that, even if a queued write also wrote it; one
  only a queued write holds keeps the bytes that write will land, read from
  the entry (a chunked one from the local chunk store); any other is
  restored or removed as before. The dead writer's walk also checks the
  queued keys under its scopes, since a queued file it removed is on no disk
  and in no state. A name it touched is re-projected and its `latest` marker
  checked whoever wrote it, so the name reads as the read model applied it;
  the queued overlay below then shows its queued version again, unless that
  is hidden. A queued name it never touched stays as the offline
  command left it. Recovery never writes a byte a commit or a queued entry
  does not hold. A queued file whose chunks are not in this checkout waits
  (`PendingContentUnavailableError`): every other name is recovered, the
  marker stays, and the next command tries again. Until then the queued
  overlay does not run, so other queued names show their applied view. An outbox entry that
  cannot be read leaves every writer not judged gone waited on, as before.
- *An older swamp cannot open a newer checkout.* The read-model state's
  schema version (`_read_model_v3.db`) is raised with the per-writer
  journal, and an older swamp refuses a newer version ("upgrade swamp"). An
  older swamp's recovery assumes one writer per checkout and would repair a
  live sectioned writer's scopes, so mixed versions never share a checkout.
  Across checkouts they stay safe: an older swamp's whole-command hold keeps
  the newer swamp's sections out, and a clean section leaves the outbox
  empty for the older swamp's recovery at take. The step is one-way; the
  way back is a read-model rebuild.
- The commit outbox (swamp-club#3490, **v3 commit outbox**) now makes a
  commit that was being appended when the process died durable, and lands it
  before this recovery runs, which then keeps its files. This recovery still
  removes everything else the dead writer left: changes staged but never
  flushed, and commits the outbox dropped.

**Dropped work** (swamp-club#3553)**.** A command that ends cleanly can
still leave files no commit names: its commit was refused (another process
took the writer lease, `version-live`, `version-reused`), its root was
abandoned, its end failed, or a write was refused after the repository wrote
its files. The checkout would then show data the datastore does not hold,
and with swamp-club#3532 a refused version sits on its own path, so nothing
ever replaced it.

- *The unit reports it.* A unit is *touched* once a repository writes into
  it: the scope's write signal (`signalChange`, and `stageTyped` before its
  builder runs), or any change it records, including the batches a root
  adopts from a committed child. A touched unit that drops work tells its
  handle (`UnitTracker.dropped`) with its root's open time and the data
  version directories it created (`VersionFloorSource.allocated`, called
  where a version is allocated, and handed to the parent with a child's
  batches; creating one also touches the unit); an untouched
  unit, such as a use case that fails validation before it writes, reports
  nothing. A read-only command writes nothing by contract, holds no lease
  and has no marker, so a write refused there (a programming error) is
  never recovered.
- *The checkout recovers when nothing is open.* Each checkout (its
  read-model state directory) counts its open units and keeps the earliest
  dropped root's open time. Teardown (`closeV3Datastores`) decides first,
  while the lease and copy state are there, whether this process still
  writes the datastore: it holds the writer lease, the lease is current, the
  commit store's fence is not above its own (a takeover the renewal has not
  noticed yet), and while replicating its copy is current; a sectioned
  writer decides this inside its teardown section (**One commit section at a
  time**). After compaction
  and the closing sync, and before the stores close, such a checkout runs
  the **Interrupted runs** recovery from that open time (floored as the
  marker's start is) once no unit of it is open; roots wait while it runs.
  The marker is then removed as usual.
- *A dropped unit's version directories are swept whatever their mtimes*
  (swamp-club#3736). A unit may put an old file in as a version's content
  (`DataWriter.getFilePath` and a move, a hard link, or an extraction that
  keeps times), so this recovery removes every unowned file under the
  version directories the dropped units created, and applies the open-time
  rule only elsewhere. That list lives in the process: after a crash, or
  when the recovery is left to the next command below, only the marker's
  start is known, and an old-mtime file of a dropped version can stay until
  the name is written again.
- *Otherwise the next command does.* A process that lost its lease, a
  checkout with a unit still open (a root waiting to open counts), a serve
  whose drain left runs that may still write (`keepV3WriterMarkers`), or a
  recovery that failed keeps its
  writer marker, and the next command in the checkout recovers it as after a
  crash. A process that lost its lease must not rebuild the checkout: another
  process may now write it.
- *Why not per key.* Removing only a unit's own keys would need the
  committed state of each key while other units of the same process are
  live: workflow runs hold model locks per step, not per run, and definition
  partitions take no model lock, so a per-key replay or restore could
  overwrite another live unit's files. Recovering once nothing is open
  reuses the tested recovery and has no such race. A behavior's data is the
  exception, below: its lock keeps other writers out.
- *Dropped data goes back before the behavior's lock does*
  (swamp-club#6304). Until it did, the next write of the name read the dropped
  version as its latest and committed data derived from it. When a unit drops
  work, the paths it wrote are recorded per behavior in
  `catalog_dropped_writes`, synced, in the catalog database. Every behavior
  lock `createModelLock` hands out on v3 puts them back (`restoringDropped`,
  `restoreDroppedWrites`): before it is released, and again right after it is
  acquired, for what an earlier release could not. Serve's single
  attempt (`tryAcquireModelLock`) restores once it holds the lock too. The restore holds the lock
  and a commit section, so no other holder writes the behavior and no commit
  lands meanwhile. It sets `latest`, then the catalog rows, then removes the
  dropped files, so a reader in any process resolves a committed version
  throughout. It never rebuilds the checkout.
  - *It fails closed.* A restore that fails at release is logged and its rows
    stay; one that fails after an acquire releases the lock and fails the run
    with `datastore_dropped_writes_not_restored` before it writes anything.
  - *Open work is judged by the files.* A read or list run writes without the
    lock, and a unit's `catalog_touched` rows stay until it ends, long after it
    committed. So when another open unit recorded the name, every file under it
    other than the dropped ones is compared with the commits. A difference is
    uncommitted work: nothing is put back, and the next holder fails with the
    same code until that run ends. A caller that only tries the lock
    reads that as busy.
  - *A commit that may still land keeps its files.* While the outbox holds an
    entry for the behavior, the rows stay, and the next holder may build on a
    version whose commit is not confirmed.
  - *A run does not build on its own refused write.* A unit that already wrote
    a name again when its first write is refused drops both, and a later write
    of the name fails with `datastore_write_after_refusal` until the lock's
    release has put the name back.
- *The rest still waits for teardown.* Definitions, run records and outputs
  whose write never reached a commit are put back by the recovery above when
  the command, or serve, ends. That recovery now also leaves alone what
  another live process of the checkout recorded: it used to delete the files of
  that process's open write.
- *Allocation keeps reading version directories.* Version allocation still
  takes the greatest version directory into account on v3: the `mkdir` claim
  is what keeps two units of one process apart before either commits. Once
  dropped work is recovered, the directories are only committed versions and
  ones a live unit staged.

Serve's background writes are pinned on v3 too
(`integration/serve_v3_background_writes_test.ts`,
`serve_v3_extension_lockfile_test.ts`, `serve_v3_remote_execution_test.ts`):
boot reconciliation and the stale-record sweep, shutdown interrupts, server
token GC, the continuation sweep, webhook and scheduled runs, the worker
gateway and data plane, the device-auth mint, `access.reload`, the grants
poller, collective refresh, the extension lockfile in the CLI and serve, and
the maintenance timer.

**The gate.** `integration/usecase_v3_fixtures.ts` runs every row of the
use-case sync characterization (`usecase_sync_characterization_*_test.ts`),
CLI and serve, solo and namespaced, on a v3 checkout. After each row a second
checkout catches up and its datastore records and catalog must equal the
writer's, and no commit may name a stream directory.
`integration/datastore_v3_opt_in_test.ts` covers setup, the refusals, the
second writer, an older binary, every v2 sync path, failed runs and roots
that throw, read-your-writes, dry-run GC and run-artifact digests. Every v2 suite passes
unchanged, apart from tests that used format 3 to stand for "a newer format",
which now use 4.

### Moving a filesystem v2 datastore to v3 (`datastore migrate-v3`)

`swamp datastore migrate-v3` moves a filesystem v2 datastore, with its full
history, into a new filesystem v3 datastore behind a short write freeze. It is
opt-in and run by hand: `rehearse`, then `cutover`, then `verify`; `revert`
switches back.

- **Rehearse** lists the v2 datastore into a manifest (every file moved,
  excluded with a reason, or refused), builds a complete v3 commit log and
  chunk store in a staging directory beside the target, and verifies it. v2
  keeps serving and no v2 lock is taken. Repeat it to bring the copy up to
  date.
- **Cut-over** refuses while any other swamp process runs or any v2 lock is
  held, then holds v2's global lock. Processes are listed with `ps` on Linux
  and macOS and with PowerShell's `Win32_Process` on Windows, under a timeout;
  a listing that fails, hangs or cannot see this process refuses. Inside the freeze it lists v2 again,
  rebuilds, and verifies; any mismatch refuses before anything changes. It
  then installs the target without its format marker, moves the checkout's v2
  record files aside (default layout), copies serve's control plane into the
  target's `_control` under the solo namespace v3 reads, rewrites
  `.swamp.yaml`, and runs a guard (a second process scan and a re-list). Any
  change, signal or error rolls back to v2 before the lock is released. The
  marker is written last, so no swamp opens the target before the guard
  passes.
- **Verify** compares the live v3 datastore with v2 as it was frozen. Commits
  after the switch, and control plane keys written after it, are notes.
- **Revert** restores the moved v2 records and the saved datastore block.
  Writes made on v3 after the switch stay in the v3 target. Before anything
  moves it writes `left-in-v3.json` into the run: each commit after the
  switch cursor still stored, the count already compacted (`folded`), and the
  target's carried control plane keys (`isCarriedControlKey`: v3's own leader,
  lease and writer records are left out) modified after `cutover.at` (unchecked when the
  cut-over died before recording it: the switching time predates the copy).
  The list is streamed, and best effort: a failure is reported as
  `leftInV3Unlisted` and the revert goes ahead. Cut-over prints the switch
  cursor. A bucket or extension revert writes the same file from the
  published lineage it restores to count commits, on the refusal as with
  `--discard-v3-commits`; its control plane keys are compared byte for byte with
  the run's staged `_control` (what the seed carried), so additions, rewrites
  and removals all show, and without that copy they are reported unchecked.
  The writer is `left_in_v3.ts`, shared by both paths.

What moves: every live data version with its metadata and latest marker,
outputs, workflow runs with their starts and snapshots, evaluated definitions
and workflows, auto-definitions, the config tier and the lockfile, each staged
with the change v3's own repository would make. What stays in the checkout,
where v3 reads it too: secrets, bundles, run logs, the run tracker, repo-local
stream directories, pulled extensions and caches. A name at the datastore root
that no rule covers refuses (`classifyV2RootName` in `v2_manifest.ts`, shared
by the walk and the verifier). v2's version floors become v3 high-water marks,
so v3 never reuses a deleted version number; a floor in a model that holds no
data cannot be carried, the rehearsal lists it, and the cut-over refuses until
`--accept-dropped-floors`. Commit times are the migration's. Run records live in `.swamp/migrate-v3/<run>/`.

A version whose `metadata.yaml` names another name or version than its path
is excluded whole as `metadata_name_mismatch`, a refusing exclusion: v3 keys a
version by the name its metadata gives (`pairsWithPut`), so it would land on
another path's record. v2 damage the verifier tags `v2_index_damage` is
repaired by `swamp doctor datastores --repair`; with `--salvage`, a removed
version whose raw survives is first copied to the repository's own
`.swamp/salvaged-v2-data/<run>/` with a manifest (metadata `unknown`) and its
number held with the version floor. That stage never moves `latest` off a
version it would salvage, so it leaves such a name. On a filesystem datastore
the unreadable versions stage that runs next salvages and rolls it back (see
[data-query.md](data-query.md#unreadable-versions)); a bucket has no such stage,
so the name stays unrepaired there. A model salvaged whole keeps only floors,
which v3 cannot carry, so its cut-over needs `--accept-dropped-floors`.

The verifier reads v2 only through its own repositories and v3 only through its
commit log and chunk store; a rehearsal also materialises a fresh read model
from the built log and compares the trees. A file v2's repository hides behind
another of the same id (a renamed definition) moves byte for byte and is a
note.

### What a second rename left behind

Until swamp-club#6508, renaming an already renamed name (`old` to `now`, then
`old` to `copy`) stored a rename marker under `old` whose metadata names `now`,
and copied a version of `old` that may not be the newest to `copy`.

- **On format 2** the marker blocks `migrate-v3` as `metadata_name_mismatch`.
- **On format 3** the log also counts that marker as a live version of `now`,
  because live versions are filed by the name in their metadata. It is a _stray
  version_: live, with no record under its own key. While it is `now`'s newest
  version, every checkout's catalog leaves `now` out.

`swamp doctor datastores` finds both in its `rename_markers` check and prints
the commands that repair them; it changes nothing itself. Only versions that
could be such a marker are opened (`misnamed_rename_markers.ts`): on format 2
those the catalog has no row for, on format 3 those recorded without a live
version of their name. Those and the stray versions come from the read model's
state (`stray_rename_markers.ts`), never from missing files, which a lazy
checkout has too. The check opens the checkout first, which catches that state
up, so a repair shows at once; a checkout that cannot open fails this check
alone. A format 2 bucket is not checked, since its files may not be
local; there `migrate-v3` names the marker.

The repair is `swamp data delete <behavior id> <name> --version <n>`, by id
because the marker holds the name the behavior had when it was written, which
another behavior may have now. It runs once for the
marker, so `old` reads as it did before the second rename, and on format 3 once
for the stray version. `DataDeleteService` accepts a version that is not on disk
only when `isStrayVersion` finds it live in the log with neither its metadata
nor its content recorded, so there is nothing it could lose. The tombstones are
the ones every delete writes, so checkouts on an older swamp follow the repair.
The copy is reported and never named in a command.

### Which doctor checks run through serve

`swamp doctor datastores` from a team member's checkout, or with `--server`,
runs in serve's own checkout. Serve gives `doctorDatastores` every check that
checkout can answer. The two that compare a checkout's cache with its format 2
bucket, `namespace_contamination` and `unpushed_files`, stay with the CLI.

The reply names each check that applies to the datastore but was not given, as
`checksNotRun` (`doctor_datastores.ts`). It is shown in log mode, carried in
JSON, and never fails the command. A reply without the field comes from an older
serve, and the CLI warns that checks may be missing.

### Freezing a v2 bucket datastore for its move to v3

A bucket's writers run on many machines, so the filesystem freeze's process
scan and `FileLock` reach too little. `holdBucketFreeze`
(`datastore_v3/migration/bucket_freeze.ts`, swamp-club#5506) is the
cross-machine fence for the bucket migration; nothing calls it from the CLI
yet.

- **Before any lock**, it refuses:
  - an extension older than `V3_BUCKET_MIN_EXTENSION_VERSION`, or one without
    the v3 hooks;
  - another swamp process on this machine (the filesystem freeze's scan);
  - any fresh v2 serve heartbeat in the control plane, judged by serve's own
    rule (`serveHeartbeatFresh`) plus a five-minute margin for a serve whose
    clock runs behind. A store that can't be read refuses too: a running serve
    is never assumed away. A per-model lock is judged the same way: held until
    its TTL and the margin have passed.
- **Then** it takes the v2 global lock, and the namespace's, through
  `provider.createLock` with a 15-minute TTL in the lock's body, which waiters
  honour. It refuses, releasing that lock, if any per-model lock the caller
  names is held.
- **Then** it refuses a marker it finds already there: another run's
  `migrating` marker (revert that run first), a `movedTo`, or a format of 3 or
  more. So two migrators run one after the other never migrate over each
  other.
- **Then** it hands the caller the lock's nonce (`onNonce`), so the run record
  holds it first. Only then does it write a migration marker to
  `_control/datastore-format`: `{format: 2, minReaderFormat: 1000, writtenBy,
  migrating: {startedAt, host, nonce}}`, whose nonce is the global lock's.
  - `minReaderFormat` sits above every reader's formats, so core's guard and
    each extension's sync gate refuse the datastore for the whole window.
  - Both parsers ignore the `migrating` field.
- **`assertHeld(step)`**, before the seed, the switch and the release, refuses
  unless:
  - each lock still names this hold (holder, host, pid and nonce);
  - the marker still carries this nonce;
  - no v2 serve heartbeat is fresh.

  A check every TTL/6 does the same. The first failure aborts `freeze.signal`,
  which the reader takes as its signal.
- **`release()`** puts back exactly the bytes the marker replaced (or deletes
  it). `release({ marker: "moved", movedTo })` writes the moved marker in its
  place, under the lock, so v2 goes from migrating to moved without opening.
  - Either way, a lock goes only while it still names this hold, so a taken
    lock is never removed from its new holder.
  - `await using` releases on success, refusal, error and abort.

**The margin.** The S3 and GCS locks, like core's `FileLock`, renew every
TTL/3. A main thread blocked for about ten minutes can therefore let the lock
lapse, and the next check turns that into a refusal. So the steps that run under
the freeze (S3) keep every synchronous step well under ten minutes. Root
`_control/` writes never take the v2 lock (`coversRootControl: false`), so the
late-write check (S5) compares the control plane too.

**What stops each v2 writer while the freeze holds.** No write is lost: each is
refused, can't write, or lands before the switch, where the late-write check
refuses the switch and leaves v2 the source of truth.

| writer | stopped by |
|---|---|
| A guard-bearing CLI or CI job started after the marker | Core's guard (`minReaderFormat` above its formats) and the extension's sync gate (`minReaderFormat` of 3 or more) refuse it before any write. If its marker read fails open, it falls to the next row. |
| A guard-bearing CLI or CI job already past its guard | It waits for the global lock, for up to twice the TTL. If the freeze ends while it waits, it resumes after the marker has changed, and its push re-reads the marker before writing (`guardV2Pushes`, every push path of a current core, whatever its extension), so it **refuses on resume**. A data upload made before the lock is an unindexed object the reader ignores. A delete made before the lock is caught by the late-write check, which refuses the switch. |
| An old binary (no format guard, no push re-read) | It waits for the global lock like the row above, but nothing re-reads the marker when it resumes, so a write after the switch is **caught at finish by the late-write check (S5)**. Running a guard-bearing core on every machine is the migration's precondition. |
| A v2 serve running when the freeze starts | Its heartbeat is fresh, so the freeze refuses. |
| A v2 serve started during the freeze | A guard-bearing serve refuses to start. An old one is seen at the next check, which refuses. Its GC, startup push, API and control-plane writes in between are caught by the late-write check. |
| A hand-written object or control-plane key | The late-write check refuses the switch. |
| Any guarded write whose marker read fails (a timeout, credentials scoped to a namespace) | The re-read passes, as the format guard's own read does, so the write is **caught at finish by the late-write check (S5)**. |

**Pushes re-read the marker.** The format guard runs once per process and
caches its answer, so it can't stop a run that passed it before the freeze
began. Core therefore wraps every provider a datastore type creates
(`guardV2Pushes`, set at startup through `setProviderDecorator`). Each
sync-service method that writes the remote first reads
`_control/datastore-format` afresh, and refuses a `migrating` marker, a
`movedTo`, or a format this swamp can't read, before the extension writes
anything:
- `pushChanged`, `preparePush`, `commitPush`, `exportCatalog`,
  `repairNamespaceContamination`, `repairUnpushedFiles`,
  `migrateMonolithToShards`;
- and the `put`, `putIfAbsent` and `delete` of its `controlPlaneStore()`.

The rest read the remote or touch only the local cache. Where the re-read sits:
- the coordinator's flush and a per-model publish push under the lock they
  hold, so the read is after it;
- a two-phase push reads before `preparePush` (which runs before any lock) and
  again at `commitPush`, under the global lock, so a run that waited out a
  migration refuses its index commit;
- an upload or delete `preparePush` made in the race with a freeze starting is
  caught by the late-write check.

The provider's own `datastoreControlPlaneStore()` is not wrapped: the freeze
writes and restores its marker through it, and the freeze requires it.

The cost is one control-plane GET per write call. Against a local S3 emulator
it took 2.7 ms at the median (3.2 ms at p95), beside 42 ms (87 ms) for a
one-file push. A `pushChanged` whose extension reports through `localSyncState`
that nothing is dirty (no dirty flag, no dirty paths, no overflow) skips the
read, so a clean command's teardown adds no round trip; it would write nothing
anyway. An extension without `localSyncState` keeps the read. The other
guarded methods always read: they run only when there is work.

**After a crash.** The marker stays, failing closed: every guard-bearing client
refuses the datastore. `swamp datastore migrate-v3 revert` clears it. By hand,
`clearMigrationMarker(store, nonce)`, given the nonce from the run record,
removes a migrating or moved marker only while it carries that nonce, never
another run's.

### Switching, finishing and reverting a bucket migration

`migration/bucket_switch.ts` takes a seeded bucket run (the seed published
the v3 prefix with `seed: <run id>` in its format-3 marker) from v2 to v3,
and back if it must. Every step records itself in the run before the change
it names, so a crash at any point either re-runs or reverts from the record.

**The late-write check.** `compareFreezePoint` compares the freeze point the
authoritative read recorded with `readFreezePointOnly`, a fresh read through
the same members with the same cache state and no data fetched. Any
difference refuses, naming each key:
- the fingerprint;
- the whole `indexVersions` map;
- each entry's object version, the only sign of an upload whose index commit
  never ran;
- the namespace's and the root's control-plane keys.

A read that fails proves nothing unchanged, so it counts as a late write.

**Cutting over:** `swamp datastore migrate-v3 cutover --to-prefix <prefix>`
publishes v3 beside v2 in its bucket; `--to-bucket <name>` publishes it to
another bucket (required when v2 has no prefix, since every prefix would lie
inside it). The v3 config is v2's own, type and credentials included, with the
bucket and prefix replaced, written in whichever form `.swamp.yaml` uses. The
cut-over refuses while `SWAMP_DATASTORE` or any other override is active, or
when `.swamp.yaml` does not itself name the frozen datastore: the switch edits
that file. The seed id is the run id with a random part, kept across retries
in the run's seed progress, so two clones never resume each other's seed; a
seed resumed against a different build refuses. A prefix an abandoned seed
marked stays refused to other runs: migrate to a new prefix, or remove it.
The seed confirms its first replica with the cut-over's own sync deadline
(`--timeout`, else the datastore's sync timeout), never serve's per-request
one, through `confirmV3ReplicatedWithin`. A cut-over retried on a run whose
seed installed a copy that never published refuses before the freeze: a
rebuild is another log, which that copy refuses.

**The switch,** under the freeze:
1. `assertHeld`, then the late-write check. A late write refuses with v2
   still migrating and the seed kept: revert, then migrate again.
2. Record `bucket_switching`: the location v2 moves to, the repository's
   datastore config, every lock nonce the freeze holds, and the intent to
   clear the seed. (The v2 marker the freeze replaced was recorded before the
   freeze wrote its own.)
3. `clearV3SeedMarker`: from here an ordinary v3 open accepts the prefix.
4. `assertHeld`, then `release({ marker: "moved", movedTo, retainMs })`: v2
   goes straight from migrating to moved, and its global locks are kept for
   the run's nonce for up to 7 days (`retain`).
5. Record which locks were kept and the intent to switch the config, point
   `.swamp.yaml` at v3, and record `bucket_switched`.

Every record names intent before its change, so revert never trusts a flag to
say a change did not happen: it undoes each one whenever the switch was
recorded.

`movedTo` is written as `s3://bucket/prefix` or `gs://bucket/prefix`, the
only forms the format guards show; another datastore type's location shows
as unreadable until its form is added.

**Keeping v2 locked.** `retain(ttlMs)`, an optional `DistributedLock`
member, rewrites the holder's own lock under its nonce with the long TTL,
fenced on the lock's own version (S3 `If-Match`, GCS generation, FileLock's
rewrite queue), and stops the heartbeat. An old binary that ignores the
marker still waits on the lock, times out and writes nothing to the index;
guard-bearing clients refuse at once. A lock that can't be retained (an
extension without `retain`, or a retain that fails) is released, and the
switch says loudly that v2 is no longer locked against old binaries: finish
promptly, as the late-write check is then the only guard.

**When the lock lapses.** Finish leaves the kept locks to lapse at their TTL,
7 days after the switch: v2 is moved anyway, and old binaries stay locked out
for that long at no cost. After it lapses, an old binary without the format
guard can write to v2 unseen: nothing locks it out and it ignores the moved
marker. So finish promptly, and let no old binary near v2 after that. That is
the limit of the migration's precondition, that every client runs a binary
with the push re-read and the seed check (older binaries ignore `seed` too).
On a FileLock with its same-host pid check, a retained lock holds only
against other hosts; bucket locks have no such rule.

**Finish** runs the late-write check again. A v2 re-read that fails refuses
and changes nothing: at finish, unlike at the switch, a late write can revert.
- Nothing changed: it records `finished`. The moved marker, the kept locks
  and every v2 object stay; deleting the objects is a separate step. A re-run
  finds the run finished, and a finished run cannot be reverted.
- A late write: it goes back only when v3 provably holds nothing of its own.
  1. Refuse while another swamp process runs on this machine, as revert does:
     one that opened v3 before the seed returns could still commit. Record
     the intent, then put the seed back first, so no new v3 open can write
     while it looks.
  2. Restore the published lineage afresh (`inspectPublishedV3`), never a
     local copy that may lag the head, and give the restore's time.
  3. Take v3's writer lease on that restore and hold it through the revert,
     so a member's v3 commit is fenced out, never stranded. Refuse, reopening
     v3 as it was, when nothing was restored (its commits
     can't be ruled out), when a v3 serve's heartbeat in the restored control
     plane is fresh (skew allowed), or when any commit lies past the switch
     cursor. It reports both sides, the late v2 keys and what v3 holds; the
     operator carries the v2 changes into v3 by hand, or reverts and re-enters
     the v3 commits.
  4. Only then revert, reopening v2.

**Revert**, whenever the switch was recorded, puts the seed back with the
idempotent `restoreV3SeedMarker`, so the abandoned prefix refuses ordinary
opens again. Once the seed had been cleared, it then restores the published
lineage, reading it as the run's own seed allows: a live v3 serve refuses,
reopening v3, and v3's own commits since the switch are reported, staying in
v3. It takes v3's writer lease for the same reason as finish. When v3 holds
commits of its own, or they cannot be counted, it refuses unless the operator
passes `--discard-v3-commits`, naming the count. It frees every recorded lock
nonce (a retain may have landed before it failed) and restores
`.swamp.yaml`. It sets the checkout's v3 copy
aside, and last puts back the v2 marker the freeze replaced, from the run
record, only while the marker still carries the run's nonce. The v3 prefix is
left inert.

**What the check cannot see** (G3): an upload to a key the index doesn't
list. v2 never serves it, and its writer's failed commit left the change in
that member's cache; the runbook collects these, as it does members' unpushed
work.

### Runbook: migrating a v2 bucket team to v3

A v2 bucket "team" is every CLI, CI job and v2 serve that shares one bucket.
v3 team mode goes through serve, so the move is one window in which the team
stops, one operator cuts over, and everyone comes back through a v3 serve. The
steps below use only shipped commands.

**Before the window**
1. Announce the window and who operates it. The operator's checkout must have
   `.swamp.yaml` naming the bucket directly (no `SWAMP_DATASTORE` or other
   override), since the switch edits that file.
2. Every member pushes (`swamp datastore sync`). Each reports anything that
   did not push, and any pending extension publish. The late-write check
   cannot see an upload to a key the index does not list, so unpushed work is
   collected here, not after.
3. Pause CI and scheduled jobs that write the datastore.
4. Everyone is on the minimum core release and on `@swamp/s3-datastore` or
   `@swamp/gcs-datastore` at `2026.12.08.2` or later. Cut-over refuses an
   older extension.
5. Every member's binary must be at least the release that recognises the
   migration and moved markers. Older binaries refuse the datastore with
   "needs format 1000 … upgrade swamp" rather than "moved to …".
6. The operator rehearses, as often as wanted, while v2 still serves:
   `swamp datastore migrate-v3 rehearse --target <dir>` (add `--full-read`
   when the operator's cache is not freshly pulled). Resolve any refusal it
   lists before the window: every mismatch is in the run's `mismatches.json`,
   and v2 damage it flags (a `latest` marker out of step, a listed version
   whose object is gone) is repaired by `swamp doctor datastores --repair -y`
   with serve stopped and the cache pushed, which drops the unreadable
   versions through the data repository and moves `latest` to the newest
   readable one. A `--full-read` rehearse marks an object the bucket lost but
   the operator's cache still holds as `restore_from_cache` instead: the repair
   keeps that version, so the object is restored from the cache. Its damage
   report also counts versions over their name's declared `garbageCollection`
   limit: v2 keeps them until its own retention runs, but the first retention
   pass on v3 (claim's, or the serve's) trims every name to its limit. Back them
   up, or raise the limit, before the window if they matter.

**During the window**
1. Stop every v2 serve. The freeze refuses while a fresh v2 serve heartbeat is
   present.
2. Rehearse once more, then cut over from the operator's machine:
   `swamp datastore migrate-v3 cutover --to-prefix <prefix>` (or
   `--to-bucket <name>`). Writes are frozen until it switches; the command
   prints the freeze time, and v2 is left marked as moved. A cut-over by a
   release whose core could not retain the extension's lock warns that v2's
   lock could not be kept: v2 is then unlocked after the switch, guarded
   only by the moved marker and finish's late-write check, so finish
   promptly.
3. Run `swamp datastore migrate-v3 finish --run <run>` before any v3 serve
   starts. It re-reads v2 for anything written since the freeze. A late write
   is reverted cleanly only while v3 holds nothing of its own and no v3 serve
   runs; otherwise it refuses for a manual reconcile. A finished run can no
   longer be reverted.
4. Commit the switched `.swamp.yaml`. In the serve's checkout, with serve
   still stopped, run
   `swamp datastore claim --address <the address members will use>`
   (or, once serve runs, the same with `--server <that address>`). From here
   direct writes to the datastore are refused, and writes go through serve.
5. Start the v3 serves from the committed config, with `--trusted-hosts`
   naming the address members use: serve rejects WebSocket upgrades to a
   host it does not trust, which the client reports as a refused token. To
   move the claim to another address later, `swamp datastore release` first;
   a serve started with a different `--address` refuses.

**After the window**
1. Each member pulls the committed `.swamp.yaml` and points at the serve
   (`serverAddress`); the next command joins through serve's head base. Only
   if that first command refuses because `.swamp/` still holds v2's
   materialised records, run `swamp doctor datastores --repair -y` to set
   them aside (through serve this needs `admin` on `access:*`, so an admin
   runs it or grants it). Those are v2's copies of records the migration
   already brought into v3.
2. Check nothing was lost: rebuild a manifest of every record and version
   (name, version, sha256) from a member and compare it with one taken
   before the window. Through serve, `swamp data query` returns 1,000 rows
   by default and at most 10,000 per call, so page a larger store.
3. Resume CI and scheduled jobs against the serve.
4. v2's locks are kept for 7 days against older binaries. Finish well before
   then.

**Revert and crash recovery**
- **Before the switch** (a crash, or a refusal during cut-over):
  `swamp datastore migrate-v3 revert --run <run>` from the same repository.
  It clears the run's migration marker by its nonce and puts back v2's own
  marker. It refuses a marker another run or a moved datastore owns, and
  refuses while the freeze is still held by a live process (wait for its lock
  to expire).
- **After the switch, before finish:** stop the v3 serves and every other
  swamp process (members' CLIs, CI); revert refuses while any runs. v3's own
  commits since the switch are counted and kept unless
  `--discard-v3-commits` is passed. Revert restores `.swamp.yaml`. Members
  check out the previous `.swamp.yaml` and resume v2 serves.
- **After finish** there is no revert: the move is complete.

### v3 on S3 and GCS (datastore rework Phase 4E)

swamp-club#3534 creates v3 datastores on buckets in solo mode: one writer at
a time across every machine (the fenced lease), with Litestream replicating
each checkout's own `commits.db` to the bucket. It is still opt-in: v2 stays
the default, and v2 datastores are untouched.

**Setting it up.** `swamp extension pull @swamp/s3-datastore` (or
`@swamp/gcs-datastore`) for the latest release, then `swamp datastore setup
extension @swamp/s3-datastore --config '{...}' --format 3`. Setup
refuses, writing nothing, in this order:

- a provider without every v3 capability: `datastoreWideLease`,
  `datastoreControlPlaneStore()`, `storage()`, `replicaTarget()` and
  `replicaPaths()` (`assertV3Hosting`, `src/domain/datastore/v3_hosting.ts`).
  The message names the minimum extension version,
  `V3_BUCKET_MIN_EXTENSION_VERSION` (2026.10.16.5, the first release whose v2
  sync also refuses a v3 bucket, swamp-club#3549; 2026.10.16.1 first declared
  the capabilities);
- an extension older than `V3_BUCKET_MIN_EXTENSION_VERSION`
  (swamp-club#3567): first the pulled extension the type was loaded from, by
  the `manifest.yaml` of its directory under `.swamp/pulled-extensions` or
  `.swamp/config/pulled-extensions` (recorded as `sourcePath` when the type
  registers), then the version the committed lockfile
  (`<modelsDir>/upstream_extensions.json`) pins that extension at, so
  teammates who install from it get a release with swamp-club#3549's guard.
  A type not loaded from a pulled extension (a local or mounted source, whose
  version is not a published one) and a lockfile with no entry pass; a
  managedConfig repo pins in its config tier, which setup does not read;
- a platform Litestream cannot replicate on: Windows while the pin is below
  0.5.18 (`litestreamAvailability`);
- a replica target the provider refuses, as it refuses it (GCS with a
  custom `apiEndpoint` the emulator variable does not name);
- a bucket prefix that is not new and empty (`inspectV3BucketTarget`): a
  format marker that is not format 3, any record in the datastore-wide
  control plane besides the marker and the verifier's
  `conditional-write-probe-` keys, any chunk in `storage()` for the solo or
  the chosen namespace, any v2 namespace (`listNamespaces`, which the provider
  must have), or v2 data at the root: `.datastore-index.json` or
  `_index/_meta.json`, read through `fetchContent` on a sync service built on
  a scratch cache, which the provider must also have. A check that cannot be
  made refuses. Known limit: v2 data that has lost both root index keys is not
  seen. The v2 root data is not read once a format-3 marker is there
  (swamp-club#3643): setup read it before it wrote the marker, a compliant
  swamp never writes v2 data beside one, and the extensions' sync services,
  which that read goes through, refuse every read of a format-3 prefix
  (`datastore_format_unsupported`, whose upgrade advice setup never shows).
  `listNamespaces` lists the bucket through the provider, so it still runs.
  Such a refusal that still reaches the check says "run the command again"
  when a marker is there by the time it is caught (another setup wrote one),
  and otherwise that the extension refused the read;
- a repository that holds records, as a v3 filesystem setup checks: the
  checkout's `.swamp/`, its namespace's, an external filesystem datastore's
  root and the current extension datastore's cache.

It then writes the marker `{format: 3, minReaderFormat: 3, writtenBy}` with
`putIfAbsent` at `_control/datastore-format`, so of two concurrent setups one
writes it and the other accepts it when it says format 3. A prefix holding
only a format-3 marker is a setup that stopped after it, and a re-run
completes it. The datastore it names is empty (no commits, chunks or
records), so another repository may complete it too, as it may a new
prefix. Setup records `format: 3` in `.swamp.yaml` and migrates, pushes,
pulls and registers nothing. `--format 3` through `--server` is refused for
now. A v2 setup of a bucket whose marker says 3 is refused.

**The format guard on buckets.** An extension datastore opens as v3 only
when its provider can host it, and never as the other format:

- config 3 and marker 3: v3; config 3 and no marker, or another format:
  refused (`DatastoreFormatMismatchError`);
- config 3 and a marker read that fails or misses the 3 s deadline: v3,
  provisionally. Every lease taken (`takeLease`, so the writer's, the
  recovery's and serve's retake) and every copy made current
  (`makeV3CopyCurrent`) first confirms the marker through the binding, once
  per process, with no tight deadline. A hand-edited `format: 3` over a v2
  prefix is therefore refused before a lease, lineage, chunk or replica is
  written there;
- an override (`SWAMP_DATASTORE`, `--datastore`, or setup's own target)
  and marker 3: v3; a `.swamp.yaml` config with no format and marker 3:
  refused (`DatastoreFormatMismatchError`), since a v3 bucket's repos always
  record `format: 3`, so a v2 repo never opens a v3 bucket;
- an override (`SWAMP_DATASTORE`, `--datastore`: the config carries
  `override: true` and no format) on a provider that could host v3, with a
  failed read: read again without the 3 s cap (60 s), and refused if that
  fails too (`UnreachableDatastoreFormatMarkerError`), never opened as v2;
- otherwise a failed read is skipped as v2, as before, with one read. A
  `.swamp.yaml` config with no format is v2: setup writes `format: 3` for
  every v3 datastore, clones carry it, and a v2 setup onto a v3 bucket is
  refused. So an offline v2 repo keeps reading from its cache.

Whatever opens as v3 on a bucket is also refused, with
`V3BucketExtensionTooOldError` naming `swamp extension update <type>`, when
the pulled extension its type was loaded from is older than
`V3_BUCKET_MIN_EXTENSION_VERSION` (swamp-club#3567), so a teammate on an old
extension cannot write. Nothing that opens as v2 is checked: an old
extension keeps reading a v2 repo, offline too. Known limit: a checkout of
a commit from before setup recorded `format: 3`, still on an extension
below the minimum, opens as v2 when the marker read fails, and only that
extension's own refusal of a format-3 bucket would stop its v2 sync; setup
now refuses a lockfile pinned below the minimum, so the setup commit and
everything after it pins a release that refuses.

**The binding.** `v3_datastore_binding.ts` says where a v3 datastore lives
and whether it replicates. Every v3 helper is keyed by a local datastore
path; a bucket datastore gets one, its local root, the checkout's copy
directory `.swamp/_datastore_v3_copies/<key>/`, keyed by the provider's own
replica root, so the internal setting tests use never moves it.
`v3DatastoreConfigOf` binds it, once per config object. The binding gives:

- chunks: the provider's `storage()`, with the default 24-hour grace;
- the lease and the lineages: `datastoreWriterLeaseStore`, at the datastore
  root;
- the replica: `resolveV3ReplicaSetting`, the provider's target (the
  internal setting still wins in tests); a bucket datastore always
  replicates, and every checkout keeps its own copy, with no shared
  `commits.db`, so no seed, no shared outbox and no Phase 3 legacy lock;
- lineage paths: `resolveV3ReplicaPaths`, which `syncAndPublishNow` passes
  to `collectV3Lineages`;
- namespaced records (signal waits, retention watermarks): the control
  plane under `ns/<namespace>/`, or `ns/_/` solo, which no namespace slug can
  reach, so a namespace named `writer` or `lineage` never meets the lease's or
  the lineages' records. Continuation claims stay checkout-local, beside
  serve's heartbeats, as on a filesystem datastore.

A filesystem v3 datastore has no binding; its helpers behave as before.
Replication is asked per datastore (`v3ReplicatesAt`), not of the process.

**Locks.** A v3 bucket datastore's global and per-behavior locks are file
locks under its local root (`lockingConfigOf`): the writer lease already
admits one writing process across every machine, so they only order the
work in that process and checkout. Two checkouts on one machine are two
local roots, so they serialise through the lease, not through these locks.
The provider's remote v2 lock is never taken: `lockingConfigOf` refuses a
v3 extension config no binding has seen. A second bind of the same root by
another config object keeps the first binding; two datastores on one root
are refused.

**Every v3 path.** Every check that opened v3 only for a filesystem datastore
now opens it for both: the repository contexts, `datastore lock`, `gc` and
`status`, `doctor datastores --retention`, `datastore config migrate`, the
end-of-command retention pass, and serve. `integration/datastore_v3_rules_test.ts`
fails on any v3 engine check joined to `!isCustomDatastoreConfig`.

**No v2 sync.** A v3 bucket context creates no sync service: no pull or push
at the locks, no hydration, no sync gate, no config, access or runtime poller
in serve. `datastore sync`, `catalog pull` and `migrate-index` are refused
with messages that say a format 3 datastore has nothing of v2's to sync,
pull or migrate (a filesystem v3 datastore keeps its own `datastore sync`
text, which swamp-uat pins), and the namespace contamination check and
repair are skipped or refused.

**Second machines.** A clone joins through `.swamp.yaml`: its first command
reads the lineage registry once and restores the current lineage (D2), with
an info line before the restore and one with its time after. Before the
restore, the join check refuses a clone whose `.swamp/` holds records, as
on a filesystem v3 datastore (**Joining a v3 datastore**). Serve's own
control plane (heartbeats, active and pending runs, claims) lives in the
datastore's namespaced control plane since swamp-club#4096, so serve on a
v3 bucket datastore reports a durable deployment mode (see "Team mode:
leader election and followers").

**Known limits.**

- A write command's replication is still confirmed at teardown, after it
  printed its result, so `--json` can print success and then exit 75 (D1's
  trade-off, `datastore-litestream.md`): the change is kept in `commits.db`
  and replicated by the next write. That is the only case a success is
  followed by a failure. Since swamp-club#3759 a command prints its result
  only once its root has committed. The CLI root helpers
  (`runCommandInRootUnit`, `runInCoordinatorRoot`) hold what a command
  writes to stdout while a v3 root is open (`src/cli/committed_output.ts`)
  and write it out only if the root committed. A commit that fails prints
  only its error. A run in log mode streams its progress, and holding starts
  at its outcome. In log mode, a non-streaming command's status lines now print
  with its result, except `data prune`'s, which stream as a run's do: on a
  populated bucket it ran 6–10 s before any output (swamp-club#3893). A v2
  root holds nothing. This is the issue's option 2 (a
  held presenter) rather than rendering after the root in each command:
  stdout is written from about 1,100 places, and holding at the root seam
  covers every command, a new one included. Serve holds a request's replies
  in `confirmRequest` the same way, on every v3 datastore.
- A commit that cannot reach the datastore's storage before its append (a
  chunk upload or check that meets a network failure) is given up, and the
  command fails with `datastore_v3_commit_unreachable` and exits 75: nothing
  was committed, so running it again is safe for the datastore. A model
  method run or workflow run says its steps had already run, since what they
  did outside swamp may have happened. When the give-up cannot be recorded,
  `MayLandLaterError` (`datastore_v3_commit_may_land`, exit 1) still applies.
- A root records which partitions its commits landed over its life, its
  checkpoints' included (swamp-club#3802), so a failed end says what was
  committed. A workflow run whose checkpoint (decision 6) had committed its
  record and whose end then cannot reach the storage fails with
  `datastore_v3_run_partly_committed` and exits 1, not 75: its record as of its
  last checkpoint is committed in the checkout's commit log and left `running`,
  so a retry would start another run. The message names each run and `swamp
  workflow recover <workflow> --run <id>`, to run in that checkout once the
  storage is reachable; that write also carries the checkpoint to the datastore
  if it had not replicated. A run whose committed record has a step in flight
  (one `workflow recover` would mark unknown) is named with that step and with
  `--acknowledge-unknown` on its recover command, since recover refuses such a
  step without it (swamp-club#3882): the run's checkpointer keeps, per run, the
  steps in flight as of the last save a checkpoint committed. `--json` adds
  `runs` (`workflowId`, `runId`, `acknowledgeUnknown`). A root
  part of whose change landed but no run record left running fails with
  `datastore_v3_commit_partly_committed` and exits 1, since 75 means nothing
  landed: a checkpoint had published part of it (`access token mint`, `worker
  token create`/`revoke`, `datastore config migrate`, the extension lockfile
  publish, serve's refusal settling), or an earlier partition or split of the
  same flush landed before a later one's upload failed. A re-run can meet what
  landed (a token of the same name) rather than redo it, so the message says to
  check what the command changed before running it again. The failed run's
  dropped final save had already written its entry in the checkout-local run
  index, so the command removes the run indexes, as a recovery does once it has
  run: its replay puts back the committed run records, and an index only
  repairs itself when its count of runs differs. An interrupted writer's
  recovery parks them for repair instead (`markRunIndexesForRepair` renames
  each to `.runs-index.repair.json`): an older swamp finds no index and
  rebuilds, as before, while this one reads the parked index as damaged, stats
  every record and reads only those changed, written or removed since, then
  writes the index back, rather than rebuilding from every record.
- A command cut off from the storage before it changed anything fails with a
  stable code and exits 75 (swamp-club#3802), when the failure passes the same
  `isNetworkFailure` test (which also counts a connection lost while a response
  body was read): `datastore_v3_storage_unreachable` while it takes the writer
  lease and readies its checkout (`holdV3Writer`), and
  `datastore_v3_catch_up_unreachable` while a reader brings its checkout up to
  date (its copy's lineage read, or the read model's catch-up, which keeps the
  commits it applied); the next command finishes it. An interrupted writer's
  recovery that meets a network failure while the writer lease is taken gets the
  first code, not the message that offers deleting its marker. A lease release
  that fails after such a failure is logged and never replaces it. Other
  failures keep their own errors.
- A team member's recovery or catch-up whose chunk reads serve refuses as not
  the leader or behind, past the CLI's read retry (see "What a follower
  refuses"), fails with `datastore_v3_catch_up_unreachable` (exit 75): the read
  model keeps the commits it applied, a recovery keeps its writer marker, and
  the next command resumes it (swamp-club#4579). The read model names such a
  commit with `ReadModelApplyRefusedError`, which carries the refusal's code,
  so "retry later" is told from a commit that will never apply. Any other
  failure of an interrupted writer's recovery carries
  `datastore_v3_recovery_failed` (exit 1), names the commit and the reason, and
  offers deleting the marker.
- `datastore_v3_replication_unconfirmed` ("this command's changes are saved
  locally") is reported only for a command that committed something
  (swamp-club#3882). The writer records the commit log's high-water mark when
  it first holds a replicated datastore, and the CLI's teardown compares it
  before closing (`v3CommandCommits`). A `V3ReplicationError` from a command
  whose mark did not move, such as a lineage that could not be recorded while
  the hold started, or a closing sync of nothing new, becomes
  `datastore_v3_storage_unreachable` (exit 75) on a network failure and
  `datastore_v3_replication_unavailable` otherwise, both saying nothing was
  changed. One decision at the boundary covers every place the error is
  thrown. A sidecar serve lost and could not replace never hides commits
  (swamp-club#4277). The owed set is per process, and only serve's upkeep adds
  to it, after serve's first writer hold recorded the mark. Every commit serve
  makes after that moves the mark, so a failed close with owed commits keeps
  `datastore_v3_replication_unconfirmed`. An owed datastore with an unmoved
  mark has nothing unconfirmed. The replication tests pin both cases. A later
  command whose closing sync fails reports only its own changes: an earlier
  command's unreplicated commits were reported unconfirmed by that command,
  and they replicate with the next sync that succeeds.
- A root's refusal-settling checkpoint before its commit is not retried once it
  fails reaching the storage (swamp-club#3802): it can meet no refusal then, and
  each retry waited out the same upload retries, about 2 s apiece.
- Once the storage is known unreachable, the teardown waits on nothing that
  cannot succeed (swamp-club#3802): `closeV3Datastores` is told so by a command
  that failed reaching it, or finds it so when a closing sync has run 2 s and a
  probe of the storage (a `has` of one chunk) meets a network failure, which
  gives the sync up as a definite failure, as a sidecar's error answer is. Then
  compaction and the recovery of dropped work are left to the next command, the
  closing sync gets 1 s, and each lease release 1 s before the lease is left to
  expire by its TTL. It holds for that one teardown. A cut of only the replica's
  traffic on S3 still waits the closing sync's 60 s: Litestream retries inside
  the sync whatever its AWS SDK retry settings, and the storage probe still
  answers. A workflow or method run whose failure has a datastore or serve
  outage in its cause chain keeps that cause and reports its
  `datastore_v3_*` or `serve_*` code (`datastoreOutageOf`,
  `src/libswamp/errors.ts`), so its teardown is told the same and leaves the
  recovery to the next command rather than running it on the exit path
  (swamp-club#4679).
- An outage that ends a command whose effectful commit may have landed is
  reported as `datastore_v3_commit_may_land` (exit 1), and `--json` keeps
  `inFlight` (swamp-club#4679): the command's last change may or may not have
  been committed. A command that only read, waited for a lock or wrote
  bookkeeping (data versions, lease ops) keeps exit 75. A lease-lost refusal
  keeps its own code.
- `--format 3` through `--server` is refused.

**Serve's retention pays for its own replay.** Serve answers a commit only
once its read model has caught up, so a commit's reply waits for whatever its
own work committed meanwhile. Each batch of serve's retention pass
(`serveRetentionBatch`) catches serve's read model up after its root unit,
inside the sync gate and through the same coalescer a reply uses, so the next
reply pays for at most what landed since (swamp-club#5374). Before, a pass of
about 100 versionLimits batches left the read model dozens of commits behind,
and the first member commit after it replayed them all past the client's
15 s. The first batch's catch-up also applies every commit serve made since it
started, leaving their files alone ("Files this process wrote stay put" under
"v3 read model").

**Retention and sweeps.** The end-of-command retention pass confirms the
command's own commits first (`confirmV3CommandReplicated`), after the
command's action returned, so they have all landed. If that fails, the pass
does not run and the closing sync reports the command's commits as before.
Once it succeeded, a closing sync that fails covers only the pass's commits:
it is logged, and they replicate with the next write. A chunk sweep on a
replicating datastore runs only after a sync that resolves after the pass's
compaction, with no commit since (the high-water mark read before the sync
and again after), so a restore never names a chunk it deleted.

### v3 writer lease (datastore rework Phase 4)

swamp-club#3359 replaced Phase 3's writer lock with a fenced writer lease.
One process holds it at a time, and every commit names the **fence** its
lease held when it was appended. Serve and whole-command holders keep it for
their life or command; a local filesystem writer holds it only around each
commit, so processes take turns at commit granularity (**One commit section
at a time**). A writer that lost the lease (a
**zombie**: paused past its expiry, then woken after another writer took
over) lands nothing.

**Records.** The lease lives in the datastore's control plane under
`writer/`: on a filesystem datastore, files under `<datastore>/_control/writer/`,
created exclusively through `FileSystemControlPlaneStore` (hard link, with a
`createNew` fallback); on any other datastore, records at the root `_control/writer/`
of the provider's writable datastore-wide store, which only a provider declaring
`datastoreWideLease` may supply (**Declared, not inferred**). Fences are zero-padded to 12 digits, so the keys sort
by fence. Only a key of exactly 12 digits whose fence is from 1 to 10^12 - 1
is a lease record; any other key under `writer/`, such as an unpadded or
out-of-range one, is ignored, so a stray key cannot alias a record or wedge
the lease (swamp-club#3375).

| Key | Written | Means |
|---|---|---|
| `writer/fence-<n>` | `putIfAbsent`, once | Fence `n` was taken, by the holder it names (holder, host, pid, nonce, TTL, `acquiredAt`). |
| `writer/heartbeat-<n>` | `put`, by fence `n`'s holder only | Its last renewal (`renewedAt`). |
| `writer/released-<n>` | `putIfAbsent`, once | Fence `n` was given up, by its holder or by `lock release --force`. |

**No compare-and-swap.** `ControlPlaneStore` offers no conditional update,
and the lease needs none. Taking over is creating the *next* fence, never
rewriting the current one: of any number of writers that see an expired
holder and race for fence `n + 1`, exactly one `putIfAbsent` wins. After it
wins, the writer lists `writer/` once more; a higher fence means a writer that
read the lease earlier got there first, and it backs off. The highest fence
key is never deleted, so a fence is never reused. A takeover prunes the
records of fences below the previous one; the previous fence's stay, so a
writer that read the lease before the takeover cannot create the fence it
replaced. The next fence is also above the store-wide fence in `commits.db`,
so a fence is not reused even if `_control/writer/` is lost.

**Expiry.** The highest fence keeps other writers out until:

- it is released; or
- its holder is judged gone by **Writer liveness** (taken over at once, as
  Phase 3 did on the same host); or
- its last renewal (or its `acquiredAt`) is older than its TTL plus
  `WRITER_LEASE_CLOCK_SKEW_MS` (10 s), judged on the taker's clock. The TTL
  is the one the fence record carries, not the taker's, so holds with
  different TTLs share a datastore safely. Serve's leadership hold takes
  `SERVE_WRITER_LEASE_TTL_MS` (15 s), so a crashed serve leader on another
  host is taken over after 25 s; every other hold (a CLI writer, a recovery
  hold) keeps the default 30 s and is taken over after 40 s. A holder judged alive is taken over after its TTL too: the takeover
  fences it, so it can land nothing more, and a stopped or hung writer does
  not keep every writer out until someone runs `lock release --force`. Its
  checkout stays protected until a higher fence exists (see **One commit
  section at a time**).

**Writer liveness (swamp-club#3564).** The fence record, the writer marker,
the checkout sidecar and each outbox entry name their writer by pid and by
its process identity: `processHostIdentity()` (the hostname, and on Linux
the pid namespace's id), the kernel's boot id (`boot_identity.ts`), and the
process's start time (`/proc/<pid>/stat` field 22 on Linux, `kern.proc`'s
`p_starttime` on macOS, read over FFI since the compiled binary may not read
`/proc` directly). `judgeRecordedProcess` (`process_liveness.ts`) decides:

- a record from another host, pid namespace or boot, or with no identity (a
  swamp from before it), is **unknown**: never gone, so the caller falls
  back to the lease's TTL plus skew and the fence. A boot id that differs is
  unknown rather than proof of a reboot, since two machines can share a
  hostname and the root pid namespace's id. So is a boot id missing on
  either side on Linux and macOS (a failed read, an image without `cat`):
  only Windows, which has no boot id, judges by hostname and pid, as
  before, so two Windows machines with one hostname on one datastore behave
  as they did. On a bucket datastore this is the normal case. The hostname
  stays in this rule: VMs restored from one memory snapshot share a boot
  id, and only their hostnames tell them apart. A file this machine keeps
  for itself (a sidecar's `presence.json`, guarded by its lock and command
  line too) is judged by `sameKernel` instead (swamp-club#3801): the boot
  id and pid namespace, whatever the hostname, so a DHCP renewal that
  renames the machine never makes its own sidecar look foreign. A process
  recognises its own records by pid and its unchanged in-process identity,
  so a renamed `serve` keeps them;
- on this kernel, a pid that is absent, a zombie, or started at another
  time than recorded is **gone**, as is this process's own pid in a record
  whose token is not this process's;
- any other present pid is **alive**. When the start time cannot be read on
  either side (Windows, another user's process, a failed probe), presence
  alone decides, as before identities were recorded; it never makes a
  record unknown, which would let outbox recovery land a live writer's
  entry.

*Known gap (swamp-club#6395).* A killed command's work is not recovered when
the machine was renamed or restarted before the next command in that checkout.
Its marker then names another hostname or boot, so it is unknown, and recovery
leaves an unknown writer alone when it held the lease only to commit, as every
ordinary command does. A Mac with no `HostName` set takes its name from the
network, so changing network is enough. No later command looks again.

Nothing is lost: that checkout still reads the versions the command finished.
Other checkouts of the datastore do not see them until the same data name is
written again, and then see only the new version. With one checkout there is
nothing to notice.

It is left as it is because it needs a kill, a rename or restart, and a second
checkout together, no user has reported it, and judging a live writer gone
would undo that writer's uncommitted work. A fix would judge a marker by
`sameKernel` for a rename, as a sidecar's own file is, and for a restart would
also record an id of the machine that outlives a boot. Cloned Linux machines
can share such an id. Tests whose child is killed and then judged by the test
process use `onThisHost()` (`integration/killed_writer_host.ts`), so a
rename during the run does not fail them.

Probes never signal beyond `isProcessGone`'s SIGURG: `isProcessDead`, whose
SIGCONT resumed a stopped process (a Ctrl-Z'd writer probed by `lock
status`), is gone, and every lock and tracker probe uses `isProcessGone`.
A probe of this process's own pid answers alive without probing, and on
Windows the probe asks the kernel in process (`OpenProcess`,
`GetExitCodeProcess`), spawning `tasklist` only for a pid it cannot open: a
synchronous spawn on every lock retry froze the whole process, the holder
included.
The fence record, marker and sidecar fields are JSON that older parsers
drop, so they need no format bump; an older swamp judges those records by
hostname as before.

A fence record that cannot be read is held by an unknown holder only while a
heartbeat for that fence was written within the longer of the taker's TTL and
`UNKNOWN_HOLDER_LEASE_TTL_MS` (30 s, the longest TTL any holder records), plus
the allowance: a 15 s serve never takes over a 30 s holder early just because
its record cannot be read. A live holder writes its first heartbeat as soon as it has taken
the fence, so a record a crashed holder left half-written (possible only where
the filesystem has no hard links) is taken over at once rather than keeping
every writer out; taking over too early only fences the slow holder.

**Clocks never decide safety.** Expiry only decides when another writer may
take over. A holder whose clock or pause made it look expired too early is
fenced, never corrupted, because:

- **Renewal** (every third of the TTL, for every hold, a read-only
  command's recovery hold included) lists `writer/` first and only then
  writes its heartbeat. A higher fence, or a released marker for its own,
  means it has lost the lease: it writes nothing, logs the loss once at error
  level, and its process refuses its own later commits at once
  (`assertV3WriterCurrent`, before each append).
- **The store-wide writer fence.** `commits.db` (schema 4) keeps the highest
  fence any writer of the datastore has taken. Taking the lease raises it
  (`raiseWriterFence`), as one step with the acquisition: when the raise
  fails, the lease is released and nothing in the process holds it. Inside
  every append's own SQLite transaction, after the partition's rules, a
  commit naming a lower fence, or none, is refused with `WriterFencedError`
  (`datastore_v3_writer_fenced`), whatever partition it is for. The
  per-partition fence rule alone would let a zombie land a commit on a
  partition the new holder has not written yet. Compaction makes the same
  check. Only a raise moves the store's fence; a commit never does.

**Zombie behaviour.** A zombie's next commit is refused, on every partition,
and the command fails with `datastore_v3_writer_fenced`; what it committed
before the takeover stands. Chunks it stored before the refusal are swept by
chunk GC like any unreferenced chunk.

**Force release.** `swamp datastore lock release --force` writes the current
fence's released marker, when its nonce still matches. Unlike Phase 3's lock,
this is safe against a live holder: its next renewal finds the marker and
stops committing, and the next writer's fence refuses anything it still
tries. A long-lived holder takes the lease back once it is free, so
a force release against a running serve frees the datastore only until
serve's next renewal (within a third of the TTL); to hand a datastore to
another writer for longer, stop serve.

**Serve.** Serve holds the lease from start-up to shutdown and renews it.
Once it loses the lease, the roots in flight on the old fence fail with
`datastore_v3_writer_fenced`, and its reads keep working. Each renewal then
tries once, without waiting, to take a fresh lease: when the other writer is
done, serve takes the next fence and its later writes land under it. Serve's
next `acquireV3WriterLock` does the same, waiting up to the lock timeout. Both
run where no other lock is held, so taking the lease again never waits behind
a model lock. Only serve's lifetime hold does this (`retakeLostV3Lease`): a
one-shot CLI command that loses the lease keeps refusing its later commits, so
it fails as a whole, as its error says, rather than landing part of itself.
Nothing in such a command joins its lost hold either (swamp-club#3564): a
later `acquireV3WriterLock`, such as the retention pass's at teardown, is
refused with the hold's `WriterFencedError`, found in memory or in the
lease's records when the renewal has not noticed yet, so it never rewrites
or removes the new writer's checkout sidecar. A check that cannot read the
records lets the join go ahead: the fence still refuses its commits.

**Refusals change nothing.** A command v3 refuses must leave the datastore
byte-identical. Lease contention (`datastore_v3_writer_busy`) exits 75, as
v2's `lock_timeout` does: nothing changed, so a retry with backoff is safe.
`datastore_v3_writer_fenced` exits 75 only when the takeover, a forced
release or a copy still being restored stopped the command before any of its
commits landed; otherwise, and always for a writer that had already published
its head, it exits 1, since a command that landed some commits is not blindly
retried (the landed rule below). `datastore sync` and `datastore migrate-index` open a v3
datastore read-only before libswamp refuses them, so they take no lease;
`integration/datastore_v3_writer_lease_test.ts` checks every refusal.

**Upgrading.** A Phase 3 `commits.db` migrates to schema 4 in place, the
first time any swamp with the lease opens it. Its unfenced history stays; the
first lease raises the store's fence, and from then on unfenced commits are
refused. The schema bump is a downgrade barrier: a Phase 3 swamp refuses a
schema 4 `commits.db` (swamps from this change on refuse a newer one with
`datastore_v3_schema_newer`), which keeps an unfenced writer that still takes
the old `writer.lock` out of a fenced datastore. While such a swamp holds a
live `_control/writer.lock`, the lease is refused as busy; the check runs
before `commits.db` is opened, so a refused write does not migrate it. One
window stays open during the first upgrade: a Phase 3 swamp that takes
`writer.lock` between that check and the migration keeps writing unfenced
for as long as its connection stays open. It is milliseconds wide and exists
only while both versions write one datastore.

**Litestream (Phase 4 D).** `v3WriterFence` gives the hold's fence, which D
replicates under (`_litestream/<fence>/`), and `checkV3WriterLease` is the
check a writer runs before it acknowledges a replicated commit. A fence is one
acquisition: every CLI write command takes a new one, while serve keeps one
fence for its lifetime. Replicating under each command's own fence would give
every command a new path and a full snapshot, so D keys the path by lineage
instead: the fence at which the checkout's replication began. A successor from
the same checkout, after a release or a crash, continues the path; a takeover
by another checkout starts a new one, and D garbage-collects the paths a
takeover leaves behind (Phase 4A in `datastore-litestream.md`). D1
(swamp-club#3416) built the sidecar, dormant: a listener on the lease
(`onV3LeaseTaken`) records each fence's lineage, and a writer's teardown
compacts, forces one sync, checks `replicated_txid` and the lease, then closes
the stores before it releases the sidecar and the lease. See "Phase 4D1" in
`datastore-litestream.md`.

D2 (swamp-club#3482) restores. While replicating, each checkout has its own
copy of `commits.db`, so the store-wide `writer_fence` fences one copy only:
across machines a zombie is fenced by the lease check every writer runs
before it acknowledges, and by the restore, which keeps only what a writer
acknowledged. A writer takes the lease, then makes its copy current from the
published lineage (the highest confirmed one, in `_control/lineage/`), then
raises the fence in it, so every commit the previous writer acknowledged is
in what it writes on. See "Phase 4D2" in `datastore-litestream.md`.

D3 (swamp-club#3489) has serve acknowledge the way a CLI write command does.
Serve holds one fence for its lifetime, so the per-command teardown sync never
runs for its requests. Instead, each write request syncs, publishes its head
and checks the lease before serve sends its reply. Concurrent requests share
those syncs. See "Phase 4D3" in `datastore-litestream.md`.

**Buckets.** The lease runs over any store with `putIfAbsent`
(`v3WriterLease`), and its tests run against the in-memory remote's control
planes too. On a datastore that is not a filesystem one, it binds at the
datastore root, outside every namespace, through the provider's writable
datastore-wide control plane: `datastoreWriterLeaseStore` returns it, and
refuses a provider that offers none or only a read-only one (swamp-club#3364;
see "Datastore-wide writes" in the format marker section). A v3 datastore on
a bucket binds it there (**v3 on S3 and GCS**, swamp-club#3534); the S3 and
GCS extensions' side was part G.

**Waiters queue** (swamp-club#5317). Without a queue, whoever read the free
lease first took it, so a waiter polling every 2 s kept losing to commands
that had just released and asked again; at three or four commands per
checkout one waited out the 60 s lock timeout. A command's whole-command hold
(`takeV3WriterHold`, any acquire with a wait above 0) now waits in line;
every other acquire (commit sections, serve, follow and claim holds, the
renewal retake, recovery) neither writes nor reads the queue, so a zero-wait
acquire behaves as before.

- A waiter that finds the lease held, or the queue not empty, writes a ticket
  `writer-queue/<arrival ms, 16 digits>-<nonce>` with `putIfAbsent`, after
  the read its `before` step runs beside. `writer-queue/` is apart from
  `writer/`, so the lease's own readers never list it, and an older swamp
  ignores it. The queue is listed beside the first lease read, so an
  uncontended acquire pays one more request but no more round trips.
- Key order is arrival order. Only the oldest live ticket (the head) may take
  a free lease; the fence still decides who holds, so the queue orders who
  tries and never makes two holders.
- A ticket carries its writer's holder record and process identity. One
  whose process is known gone (a process on this host that has ended, judged
  as the lease judges a holder) is deleted on first sight, so a waiter killed
  in line (a second Ctrl-C, SIGKILL) never delays a later command.
- Otherwise a ticket is live while its counter keeps changing as each reader
  sees it on its own clock, never by comparing clocks: one unchanged for the
  TTL is deleted, so the next command does not wait on it again; a live
  waiter that slow queues again at the back. A reader whose poll sleep
  overran by half a TTL was paused and watched nothing, so it starts its
  clocks again rather than judge every ticket dead. Time spent reading
  tickets is not a pause: a waiter behind many dead tickets still skips
  them. A waiter whose ticket was deleted queues again at the back. A
  waiter's ticket is deleted when it takes the lease, gives up or fails.
- Cadence: on a filesystem datastore the head polls every 50 ms, the rest
  every 500 ms, refreshes every 500 ms, and the TTL is 10 s (above a 5 s
  synchronous SQLite wait). On a bucket the head polls every 500 ms, the rest
  every 2 s with a refresh each, and the TTL is 12 s.
- A waiter fails only when the lease has not gone to a new holder for the
  lock timeout since it queued or since the last grant it saw (a holder
  retaking its own lease raises the fence but grants nobody), or at a 10
  minute ceiling; a lock timeout the user set (`SWAMP_LOCK_TIMEOUT_MS`) also
  caps the whole wait. Every 10 s it logs its place in line and who holds the
  lease.
- Limits: arrival is each waiter's own clock, so on a bucket shared by
  hosts whose clocks differ the order follows the skew (the fence still
  allows one holder); and a waiter reads every ticket ahead of it in turn,
  so a queue far longer than one checkout's commands slows each poll.
- The queue orders the commands of one checkout. Across checkouts in team
  mode, commands write through serve, which holds the lease for its life.

Mixed versions: an older swamp neither writes nor reads tickets. It takes a
free lease when it reads one between the head's polls, and while a queue
exists it rarely does, so during an upgrade older commands may wait longer
than before.

### v3 commit outbox (datastore rework Phase 4)

swamp-club#3490 (Phase 4 F) makes a commit a v3 writer was appending when
its process died (SIGKILL, OOM, power) durable, and lands it once. Before
it, a unit's pending commits lived in memory, and the interrupted-writer
recovery (swamp-club#3299) could only remove what the dead writer left.

**Store.** The outbox is a SQLite file of its own, `commits-outbox.db`,
beside whichever `commits.db` the checkout uses (`v3OutboxPath`: the
datastore's, or while replicating the checkout's own copy), never a table in
it. An unsent commit must not count as a commit; Litestream replicates only
`commits.db`, so the outbox never reaches another machine; and a D2 restore
replaces `commits.db`'s content without touching the outbox, whose entries
the fence chain then judges. The file is created by the first lease taken
on the copy, never by setup, and with `synchronous=FULL`, like `commits.db`.
Schema 2 (swamp-club#3564) adds each entry's `writer_process`, the preparing
process's identity, and `left_at_fence`; the commit body's `CommitWriter` is
unchanged, so `commits.db` needs no bump. Schema 3 (swamp-club#3586) adds each
entry's `abandoned_at` and the chain's `pending_fence` (**Fences**, below);
neither touches a commit body or `commits.db`, so again only the outbox is
bumped. Schema 4 (swamp-club#3693) changes no table: an entry's commit may
now hold puts with a file access, which a swamp at schema 3 would reject as
an unknown field. Each bump is a one-way upgrade: an older swamp refuses a newer outbox
with `commit_outbox_schema_newer` ("upgrade swamp"), since it would land an
abandoned entry or misjudge a left one. Without replication the outbox sits beside the shared
`commits.db`, so the first new swamp to open it, a read-only command
included, upgrades it for every checkout of that datastore.

**Lifecycle.** For each group a flush appends, under the partition's lock:

1. the head is read with its commit's txnId (`headIdentity`);
2. the commit is **prepared**: written to the outbox with that head as its
   **base**, its unit, its fence and writer, and the chunks it names. A
   seq-gap rebuild prepares again with its new base; the entry keeps its
   first creation time and its place in the outbox's order;
3. it is appended, then the post-commit chunk check runs, then the entry is
   **settled** (removed). Once the append returns the commit has landed: a
   check that then fails is a warning, never a failure that would drop the
   landed work (swamp-club#3586).

A refusal gives up the refused entries, and every run entry of the unit with
them (decision 7). An abandon, or a unit whose commit ends failing, gives up
the unit's entries: that failure was reported to the caller, so a later
recovery must not land them. Giving an entry up (swamp-club#3586) first
marks it **abandoned** (`abandoned_at`, fsynced), then removes it. Recovery
drops an abandoned entry before any other rule, whatever its writer's state,
an entry a recovery left for its writer included. A removal that fails is
logged, the original outcome stands, and the handle retries it when it
closes; the mark already keeps the entry from landing. When neither the mark
nor the removal can be written (a disk that stays full), the unit fails with
`MayLandLaterError` (`datastore_v3_commit_may_land`, exit 1): its change may
already be in the datastore, or be landed by the next writer, so the command
must not simply be run again. An operation that fails and then cannot give
its commit up this way fails with it too, carrying the operation's own
error: a caller ending a unit after a failure logs most errors of the end,
but rethrows an `UnrecordedEndError`, which `MayLandLaterError` is. So a
process that dies, or a failure that
could record nothing, leaves entries a recovery may land.

**What a failed append reports** (swamp-club#3586). After an append that
fails, a prepared group asks the commit store whether its txnId landed: a
writer that took over may have landed the entry (its recovery runs under a
newer lease), or the append failed after its commit. A landed group counts as
appended, settles, and the unit goes on; a fenced writer whose only group a
successor landed reports success, while groups after it, which never landed,
still fail. A landing that cannot be read is reported as `MayLandLaterError`.

**Durability.** Every outbox write is fsynced (`synchronous=FULL`) except a
settle (swamp-club#3506). A settle lost to a power cut brings its entry
back, and the next recovery, finding its txnId landed, settles it again; it
is most of the per-commit saving. A discard (a refusal, an abandon, a failed
end, a retried owed removal) and a recovery's drop are fsynced: their
outcome was reported, and an entry back from a power cut on an unchanged head
would be landed by the next recovery. SIGKILL and OOM lose no WAL frame
either way.

**Recovery** (`recoverCommitOutbox`) runs under a writer hold: when a
writing command or serve first holds the lease (`recoverAndMark`, before
the interrupted-writer recovery), again when serve retakes a lost
lease, and when a commit section takes the lease from a holder that did not
release it clean (an unclean release, an expiry or a forced release). A
section that takes a cleanly released lease skips it: a clean release
means the outbox held no unsettled entry (**One commit section at a
time**). A read-only command recovers the outbox only when it holds the
lease to commit a dead writer's finished data versions. For each entry, in
preparation order, run entries of a unit last:

- it was abandoned: it is dropped quietly, as its unit already reported
  the failure;
- its txnId already landed (the writer died before settling): the chunk
  check runs, and it settles. This is read for every entry before any
  other drop reason is judged (swamp-club#3586), so a landed entry whose
  settle was lost is never dropped as `stale-fence`, `overtaken` or
  `expired` and reported lost. An `expired` entry older than
  `COMPACTED_TXN_RETENTION_MS` may have had its txnId pruned; its drop says
  its changes may or may not be in the datastore;
- the partition head is still its base: its commit is rebuilt at that head
  under the recovering writer's fence and identity, its chunks are checked
  present (on a storage that reads sizes, at their size: a torn chunk counts
  as missing, swamp-club#3617), the chunk directory barrier runs over them
  (`ChunkStore.syncStored` over every chunk its blobs name, swamp-club#3617),
  and it is appended; an entry naming a missing or damaged chunk is dropped
  (`missing-chunk`), and the interrupted-writer recovery may then sweep the
  file it wrote, correctly, since it was never acknowledged;
- otherwise it is dropped (`head-moved`): landing it would overwrite what was
  committed since.

A drop is logged once, naming the dead process and why; the changes are not
in the datastore, and the interrupted-writer recovery removes their files.
A landed entry whose chunk check finds one missing or damaged keeps its
warning; when the interrupted-writer recovery runs in the writer's checkout,
its replay puts such chunks again from the checkout files through the
checkout-copy guard (swamp-club#3617).
An entry dropped or refused takes its unit's run entries with it. Recovery
does not leave a removed version out as a live unit does: a prepared entry
refused as `version-reused` is dropped whole, since the dead process's unit
and checkout state are gone (swamp-club#6030).

The barrier before landing exists for entries an older swamp prepared: it
stored chunks with their renames perhaps still in the page cache. A barrier
that fails throws out of the recovery before the entry is appended, so it
lands nothing and the entry stays for the next recovery; entries landed or
dropped before it stay so. The barrier syncs directory entries, not file
contents: a chunk whose bytes an older swamp never synced can still be torn
by a power loss after landing. That is the documented legacy gap (see
"For extension authors" under "v3 chunk storage"); the size check before the
barrier catches a chunk already torn.

**Fences.** Every lease take (each commit section of a local writer, each
whole-command hold) takes a new fence, so an entry's fence is always below
its recoverer's. The copy records each fence it takes as a **chain**
(`decideFenceChain`): one above the last fence continues it. Every lease
take on the copy goes through `V3Datastore.raiseWriterFence`, which notes the
fence in the outbox (`pending_fence`, fsynced), raises `commits.db`'s
`writer_fence`, then records the fence in the chain. The two files share no
transaction (swamp-club#3586): a writer killed, or failing (`SQLITE_FULL`),
between the note and the record leaves the note, and the next note folds a
note one above the chain's last fence into the chain before replacing it, so
this copy's own fence is never taken for another copy's. A note proves only
that fence; any other gap is judged by mode. In shared mode the datastore
has one copy and every writer recovers before it writes, so a gap (a fence a
writer took and died with before raising it) continues the chain. While
replicating, a gap may be another copy's, and restarts the chain; a fence
granted to a writer that died before noting it cannot be told from one, so
it restarts the chain too. A fence below the last one means the lease's
records were recreated, and restarts the chain and the floor. An entry
whose fence is below the chain's start may have been prepared before another
copy took the lease, and is dropped (`stale-fence`). The **floor** is the fence of
the last completed recovery; an entry below it was prepared by a writer
that had lost the lease after its successor recovered (`overtaken`). An
entry whose writer may still be running (this process's units, or a writer
judged alive by **Writer liveness** from the identity it prepared the entry
under) is left for it, and marked with the fence of the recovery that left
it: the floor does not drop a left entry, which existed before the floor
rose, so a later recovery lands it once its writer is gone. Preparing the
entry again clears the mark. A left entry whose writer then resumes and is
refused is kept from landing only by that writer giving it up, which its
abandoned mark makes survive a failed removal. A writer this process cannot
judge (another
host or namespace, or an entry from before schema 2) counts as gone: the
recovery runs under a newer lease, so that writer is fenced already. In shared (non-replicated) mode every
take that follows an unclean release recovers before it writes, and a clean
release leaves no entry, so no writer can come between a dead writer and its
recovery; the stale-fence drop applies across copies.
Turning replication on drops and reports what the shared `commits.db`'s
outbox holds when a copy is first seeded from it.

**Chunks** (gap 2 of the chunk sweep, above). Chunk collection counts the
chunks an outbox entry names as referenced, in its candidate check and its
re-check after deleting, and marks itself in progress in the outbox with a
heartbeat each batch (`OUTBOX_SWEEP_STALE_MS` after the last one, a killed
sweeper stops counting); its epoch moves when a sweep starts and when it
ends. A writer reads the sweep state before storing a group's content and
again after preparing it, and checks its chunks before the append when a
sweep was in progress at either read or the epoch moved
(`sweepMayOverlap`), restoring any missing one from its live source.
Otherwise a sweep that deletes one of its chunks started after the entry was
prepared, and its re-check sees the entry and puts the chunk back. A batch
already in flight at the prepare may have judged a chunk unreferenced before
it, and delete it after the writer's check (swamp-club#3586): so a writer
that may overlap first waits for that batch, which the collector runs inside
its `SweepMonitor.batch`, from its reference check through its re-check
after deleting. A sweep runs only under the writer lease, so an overlapping
writer is in the same process and waits on it in memory. By then the
re-check, seeing the entry, has put the chunk back, and the writer's check
holds until its append. Either way no landed commit names a chunk a sweep
deleted, and a writer that dies after its append needs no content source. The collector also checks the
writer lease before and after each batch's deletes, and puts a batch back
when the lease was lost. A sweep on another copy is fenced by that lease
check, not by this copy's outbox.

**Retry age.** `OUTBOX_RETRY_BOUND_MS` is 7 days: an outbox entry older than
it is dropped (`expired`), and no retry, a unit's in-memory one included, is
appended past it (`retry-expired`). Compaction prunes `compacted_txns` rows
of commits made more than `COMPACTED_TXN_RETENTION_MS` (8 days: the bound
plus a day for clock skew) before it, except the compaction point's own,
which a high-water mark check reads. Each compacted txnId's commit time is
kept in `compacted_txn_times` (schema 5); txnIds compacted before schema 5
count from the migration. A retry inside the bound therefore always finds
its txnId and lands once.

Compaction needs no time window of its own for this (swamp-club#3916). Every
store lookup that decides whether a commit landed reads `compacted_txns` as
well as `commits`: the duplicate check of an append, the cold rebuild of a
partition from its snapshot, and the outbox recovery's landed check. So a
commit folded a moment after it landed is as findable as a stored one:

- a retry of it, cached or rebuilt cold, is a `duplicate` at its own seq;
- an outbox entry for it settles rather than dropping as `head-moved`;
- a retry whose first attempt never landed is rebuilt at the current head,
  above the point, and lands once.

The proof is in tests that fold young commits through the policy's own path
(`compactIfDue` in `v3_datastore_test.ts`), the outbox recovery after a fold
(`datastore_v3_outbox_test.ts`), and the outbox model property test, which
compacts through the newest commit at any step and fails if an entry whose
commit landed is ever dropped. Each was mutation-checked against removing
`compacted_txns` from the lookup it relies on.

**What each mechanism covers.**

| Left by a writer that died | Outbox | Interrupted-writer recovery (#3299) |
|---|---|---|
| A commit prepared, not yet landed | Lands it once, or drops and reports it | Keeps its files when it landed, removes them otherwise |
| A commit landed, not yet settled | Settles it, after the chunk check | Keeps its files |
| Changes staged but never flushed | Nothing: they were never prepared | Commits the data versions it finished writing; removes the other files and catalog rows |
| A run never committed | Nothing | Commits its finished data versions and removes its other leftovers; the run stays as its last landed record shows |

Unless it commits finished data versions, a read-only command's
interrupted-writer recovery holds no lease, so it cannot recover the outbox,
and removes a killed writer's file as uncommitted. The next writer's outbox recovery then lands that commit, and
the file comes back at the next catch-up: the end state is right, but the
two recoveries disagree in between (swamp-club#3586).

**Phase 5.** Team mode's outbox forwards commits to serve's leader. It fits
the same `CommitSink` seam. Serve's side, which appends a forwarded commit
through this outbox, is "Team mode: serve's datastore API" below. The CLI's
side, `createServeCommitSink`, wraps this sink over a store that forwards to
serve: "Team mode: the CLI's serve upstream" below.

### Team mode: serve's datastore API (datastore rework Phase 5)

In team mode a team writes a v3 datastore through `swamp serve`, which holds
the writer lease. Laptops and CI hold a serve token, not storage credentials.
swamp-club#3915 adds serve's side, `src/serve/datastore_api.ts`. It is the
security boundary for the rest of team mode: the CLI's serve upstream and
`swamp datastore claim`/`release` build on it (see "Team mode: claiming a
datastore").
The lock routes are "Model locks" under "Team mode: the CLI's serve
upstream" (swamp-club#3985).

**The endpoints.** Every route is under `/api/v1/datastore/{namespace}/`.
`{namespace}` is the storage namespace: the slug, or `_default` for an
unnamespaced datastore. A mismatch is 404, and a server whose datastore is not
v3 answers `409 datastore_not_v3`. Every request is authenticated with serve's
bearer token, which OAuth mode mints too. In `--auth-mode none`, routes are
open as the rest of `/api/v1/` is, behind the same origin checks, and commits
are stamped `@anonymous`.

| Route | Purpose |
|---|---|
| `POST chunks/has` | `{hashes}` (at most 1,024): the ones serve holds that the caller may reference, touched so GC keeps them |
| `PUT chunks/{sha256}?partition={p}` | One chunk for a commit to `{p}`, hashed as it streams in, recorded in the upload ledger; needs the partition's least write access (below), `admin` with no partition |
| `GET chunks/{sha256}` | A chunk's bytes, with one `Range`; 404 to a caller who may not read it; 503 `chunk_access_undecided` when that could not be decided within the request's limits |
| `POST partitions/{p}/commits` | One commit and the chunks it carries: `{seq, commit?, parentTxnId?}` (the commit as serve stamped it, and the txnId before it, when the caller may read them), or a conflict |
| `POST commits` | Several partitions' commits in one request (feature `commit-batch`): a header `{items: [{partition}], release?}`, then each commit framed as above. Applied in order through the single route's checks, stopping at the first that does not land; serve's read model is caught up once for the batch, a commit skipping its own catch-ups while the read model is current for what it is judged against (a commit to an integration, delegation or policy behavior still catches up and reloads at once); confirmed as replicated once; `{results: [{status, body}], released?}` with each result what the single route would have answered. `release` ends the caller's own command lease once every commit landed and is confirmed, never an explicit lease |
| `GET partitions/{p}/commits?after=&limit=&bounded=` | A partition's commits after a seq, and its head: catch-up. With `bounded=1` serve may end the page early (**Bounded commit pages** below) and then answers `through`, the last seq it read |
| `GET changes?cursor=&limit=&anchor*=` | Commits after a feed cursor in this namespace, filtered to what the caller may read; with `anchorNamespace`, `anchorPartition`, `anchorSeq` and `anchorTxnId`, also `anchor: {verdict}` (`held`, `unchecked`, `behind` with `serveHead`, `other-commit` with `serveTxnId`), checked as the caller would check it |
| `GET base?after=&limit=` | The compacted base of this namespace, a page at a time, filtered to what the caller may read: `{point, entries, next?}` |
| `POST locks` | `{lockKey, ttlMs?, waitMs?, catchUp?}`: serve's own lock on a behavior or a workflow run's claim, held for the caller: `201 {leaseId, lockKey, ttlMs, expiresAt, catchUp?}`, or `409 lock_held`. With `catchUp: {cursor, anchor?}`, the grant carries the first changes page after `cursor` (up to 4 MiB, `more` when it stops early) and the anchor verdict, built as `GET changes` builds them for the caller; a compacted feed is answered as `refused`, and a page that cannot be read is left out, never failing the grant |
| `PUT locks/{leaseId}` | `{ttlMs?}`: renews the caller's lease, authorised again; `404 lease_not_found` once it ended |
| `DELETE locks/{leaseId}` | Releases the caller's lease; `404 lease_not_found` when it already ended |
| `DELETE locks/requests/{requestId}` | Cancels the caller's lock request by the `requestId` its `POST locks` named: a lease granted for it is released, and one serve would grant later, from a request still queued, is refused (swamp-club#4559) |

A request's deadline is the client's flat timeout (`SWAMP_SERVE_TIMEOUT_MS`,
30 s by default) plus its body at 256 KiB/s
(`MIN_SERVE_UPLOAD_BYTES_PER_SECOND`), so a large commit is not cut off at
30 s on a slow link; a request without a body keeps the flat timeout. Serve
reads a commit's carried chunks in order and stores each while it reads the
next, at most `CARRIED_PUT_CONCURRENCY` (4) per request. Chunks read and
waiting on storage are bounded across all requests by
`CARRIED_BYTES_IN_FLIGHT_BUDGET` (128 MiB), taken once a chunk is read so a
slow sender holds none of it; a request waiting for room holds the one chunk
it has read, so the bound is the budget plus one chunk per waiting request.
The wait is never refused, and a failed store fails the request with nothing
recorded in the upload ledger. A request stopped because the command's own lease lapsed
unrenewed fails as `datastore_v3_lease_lapsed`
(`ServeLeaseLapsedRequestError`, naming the request and its size), with the
exit code serve being unreachable has.

`{p}` is a canonical partition key, percent-encoded once more in the path.

**Large bodies that carry chunks go over HTTP/1.1.** A member's client sends
a chunk upload, commit, commit batch or quarantine deposit whose body carries
chunk bytes and is at least 2 MiB (`BULK_MIN_BODY_BYTES`) through its own
keep-alive HTTP/1.1 client, and every other request over the HTTP/2
connection serve negotiates. One HTTP/2 stream is held to its flow-control
window per round trip, which capped a member across the Atlantic at about
1.7 MiB/s where one HTTP/1.1 connection on the same path carried about
9.8 MiB/s, and Deno exposes no window setting on either side. Below 2 MiB a
fresh connection's handshake and slow start cost a far member more round
trips than the warm stream's window does, and since each command is its own
process the first large body opens that connection; a workflow step's small
chunked outputs therefore stay on HTTP/2. Two large uploads at once each open
their own HTTP/1.1 connection. A node retired as unreachable or not serving
retires both clients. The HTTP/1.1 client drops a connection idle for 30 s
(`BULK_POOL_IDLE_TIMEOUT_MS`), before a proxy or load balancer on the path
would, so a commit is not written into a connection being closed under it;
`Deno.serve` itself keeps an idle connection open.

**Fewer round trips per write (swamp-club#4525).** A member's one-step write
is a lock answered with the catch-up, then one `POST commits` carrying the
write and ending the lease: two requests where it was eight. A workflow step
is its start, its lock, and one batch of its data and run record; the run's
opening record, evaluated workflow and snapshot share one batch, as do its
report and final record. A serve without `commit-batch`, or whose replies lack
the new fields, gets the requests of before: the client falls back on each
field's absence, not only on the feature header, since a follower's forwarded
reply carries its leader's header.

**A commit request** is `application/vnd.swamp.commit+v1`: a 4-byte big-endian
length, a JSON envelope `{expectedSeq, txnId, fence?, ops, chunks}`, then the
bytes of each chunk in `chunks` (`{sha256, size}`), back to back. The envelope
takes no other field. The principal, writer, namespace and seq are serve's,
and an envelope naming any of them is refused. The partition is the path's,
and every intent must belong to it.

**Per commit, in order:**

1. Authenticate, and rate-limit: the data plane's own token bucket per
   principal (`checkPrincipalDataPlaneRate`, 6,000 a minute with a burst of
   1,024, so a member's 32-step fan-out of lock, head, commit and release
   requests is not throttled), apart from the general bucket other routes
   spend (`checkPrincipalRate`, 600 a minute with a burst of 200). The per-IP burst
   and the failed-token limiter count only failed authentication, so one CI
   host's chunk traffic is not capped at 50 requests a minute; at most 200
   attempts per token name authenticate at once.
2. Read and check the envelope. Its ops are built by `opFromJSON` and
   `createIntent`, as stored commits are.
3. Catch serve's read model up, then authorise every op's access with
   `authorizeCommit` (`src/domain/datastore_v3/commit_authorization.ts`),
   content deferred. Its bindings are below.
4. Ingest the carried chunks (`src/infrastructure/datastore_v3/chunk_ingest.ts`).
   Each is hashed as it is read and refused when its bytes do not match, so
   nothing is staged and nothing is committed. It is stored through a
   `ChunkBatch`, whose barrier makes it durable before the commit.
5. Unless the txnId already landed, check content
   (`ForwardedContentAuthority`, `src/serve/forwarded_content_authorization.ts`),
   outside the forwarded lock: "Content checks" below. Then, in the commit's
   forwarded section ("Forwarded sections" below), answer a txnId that landed
   as its duplicate, authorise access again, check
   that no record the content was judged against moved (`409
   content_changed` otherwise: check again and retry), and prove possession:
   see below.
6. `commitForwarded` (`src/infrastructure/datastore_v3/forwarded_commit.ts`)
   appends the commit through the v3 handle's `appendForwarded`, which uses
   the same sink, partition lock, outbox prepare and settle as serve's own
   units, and serve's writer, fence and namespace. Under the lock it checks
   the head against `expectedSeq` and refuses a moved head rather than
   rebuilding the commit. It lands at `expectedSeq + 1` under the client's
   txnId. Serve's own units and forwarded commits queue on one set of
   partition locks, so they never race on a head.
7. Stamp: `principal` is the authenticated caller, and `writer` is serve's
   `CommitWriter` (host, pid, instance), because serve is the process that
   appends.
8. Catch serve's checkout up (one catch-up at a time, shared by the commits
   that wait for it), which writes the query catalog's rows, and reload the
   policy snapshot when the partition is a control-plane behavior's. It does
   not invalidate the catalog: that would make the next catch-up replay
   every commit (swamp-club#4387). A revoked grant
   or token is therefore refused on the next request, whatever
   `--grant-reload` says. A failed catch-up is reported as a `warning` on a
   success, since the commit has landed.
9. Wait for replication (`confirmReplicated`), as a WebSocket write does.
   Then reply `{seq}`.

A retry under the same txnId answers with the landed seq (`duplicate: true`)
when the landed commit has the same ops and principal, and
`409 txn_id_reused` otherwise.

**Binding rules** (`checkCommitBindings`, then `authorizeCommit`). The first
refusal fails the whole commit with `403` and the op's index:

- A `lease` op is refused: only the lease machinery writes leases.
- Every put's and tombstone's intent belongs to the commit's partition.
- **Key to aggregate** (`bindKey`, `src/domain/datastore_v3/intent_key_paths.ts`).
  The key must be in the layout its aggregate's repository writes. A data
  save or append owns its version's files and the name's latest marker. A
  versioned removal owns only that version's files, and a version-less one
  only the marker. A rename owns both names. A behavior definition's key
  names its type directory, and a file named by a uuid is bound only when
  ownership allows it. An output (`outputs/{type}/{method}/{modelId}-{stamp}.yaml`)
  binds only to the behavior whose id names the file, which is how the output
  repository finds a behavior's outputs: a behavior cannot create outputs
  for another of its type.
- **Op kind to intent kind**: a table of which intents ride a put and which a
  tombstone. A version-less `data.delete`/`data.gc` may put the lowered marker
  or tombstone it, and a move's old key is tombstoned under its create or edit
  intent. Control-plane intents are puts.
- **`data-version` ops** pair with a `data.save`, `data.append` or
  `data.rename` put of their own metadata key, whose metadata names the
  version that key holds. A rename records both names' versions.
- **Definition kind and behavior type**: a behavior definition's type comes
  from its record key, never its content, and every op of the commit must
  agree on it.
- **Key ownership**: a key whose file another partition owns now, as serve's
  read model has it, is refused. The exceptions are the counterpart of a
  definition rename, and a put of a key whose owner removed it. The other
  name of a rename is the client's to choose, so each half of a rename also
  needs `write` on that name (`writeAccessesOf`). Without that, a caller
  with `write` on one definition could tombstone, or for a vault overwrite,
  any other by naming it as the counterpart.
- **Version raise** (`checkVersionRaise`, in the forwarded section after
  access is authorised again, and in an accepted quarantined change's). A
  `data-version` op, a versioned removal, or a put of a version's `raw` or
  `metadata.yaml` may name a version at most `MAX_VERSION_RAISE` (1,000,000)
  above the name's high-water mark before the commit: a mark pushed toward
  2^53, or a version file a checkout allocates above, would leave the name no
  safe version to allocate. The limit is relative to the mark, so the next
  allocation (the mark plus one) is never refused, as it would be at an
  absolute cap. A refused commit is a `403` `commit_refused`
  (`version-out-of-range`), which a client's unit takes as a failed commit,
  not a partition refusal; a refused accept is a `409` `quarantine_refused`
  and the change stays held. Serve's own writes and the migration are not
  checked (swamp-club#6029).
- **Spellings that alias.** An aliased spelling of a key nothing owns
  reaches no other key's file on a case- or normalisation-insensitive
  filesystem: the read model skips it (see "Spellings that alias" under the
  v3 read model).

`integration/datastore_v3_*_staging_test.ts` run every repository write on
v3 through `withAuditedV3Env`. Each scenario's commits must pass these
bindings, so a repository write a forwarded commit would be refused for fails
its gate.

**A forwarded write needs what serve's handlers need** (swamp-club#3922):
the access in the table below, and for a put that carries content serve acts
on, the checks "Content checks" lists. Until #3922 every forwarded write
needed `admin` as well.

**Intents to actions.** Each op is decided with serve's decision service, its
admin fallback included (`isCallerAuthorized`, audited on refusal). The
resource is the same one serve's handlers check for the same write:

| Intent | Write needs | Read (changes feed) needs |
|---|---|---|
| `data.save`, `data.append`, `output.save` on a behavior | `run` on `model:<name>`, as a method run that writes them is decided | `read` on `data:<name>`; outputs `read` on `model:<name>` |
| `data.delete`, `data.rename` | `write` on `data:<name>`, as serve's `data.delete` and `data.rename` | `read` on `data:<name>` |
| `data.gc` | `write` on `data:*`, decided for the whole kind (any data deny refuses), as serve's `data.gc` | `read` on `data:<name>` |
| `output.delete`, `evaluated-definition.delete` | `write` on `model:<name>`, as a behavior delete that removes them | `read` on `model:<name>` |
| Any intent on a control-plane behavior (`swamp/grant`, `swamp/group`, `swamp/server-token`, …), and the control-plane intent kinds | `admin`, on its `access:` record | `admin` |
| Any intent on a `--restricted-model-types` type | `admin` | as its kind |
| `run.create`, `run.update` | `run` on the workflow | `read` on the workflow |
| `run.delete`, `run-snapshot.delete`, `run-start.delete` | `write` on the workflow; `admin` on it when the stored run record is serve-driven or holds an approval decision, or cannot be read | `read` on the workflow |
| `definition.delete`, `evaluated-workflow.delete` | `write` on `model:`, `workflow:` or `vault:` by kind | `read` on it |
| `definition.rename-from` | `write` on both names the rename joins | `read` on it |
| `definition.create`, `.edit`, `.rename-to` of a behavior, workflow or vault | `write` on the definition, both names for a rename, and its content checks | `read` by kind |
| `evaluated-definition.save`, `evaluated-workflow.save` | `run` on the behavior or workflow (`admin` for an admin-only type), as saving an evaluation is decided (swamp-club#3940), and its binding | `read` by kind |
| `auto-definition.save` | `run` on the type and the behavior, and its content checks | `admin` |
| `run-snapshot.save` | `run` on the workflow, and its binding | `read` on the workflow |
| `run-start.save` | `run` on the workflow, and its content checks | `read` on the workflow |
| `definition.delete`, or a move's tombstone, of a vault config | `admin`: serve's API never removes a vault config | `read` on it |
| `auto-definition.delete` | `write` on the behavior | `read` on it |
| `lockfile.write` | `admin` | any authenticated caller |

A behavior no definition holds, or whose definition has another type, is
decided as `model:<id>`, so only a wildcard grant matches it.

The table was checked against every serve write handler's decision. Where
the forwarded path differs it is stricter: the lockfile needs `admin` on
`access:*` where extension commands check `admin` on `model:*`, and run
records need `run` where approve, reject and signal check their own
actions.

**Forwarded sections.** Writers compete only on what they are judged
against. Each forwarded commit is classed by
`forwardedCommitClass` (`src/domain/datastore_v3/forwarded_commit_class.ts`):

- **Shared**: data, outputs, evaluated definitions and workflows, run
  records, starts and snapshots, outside access-control partitions. Almost
  every commit a team writes is shared.
- **Exclusive**: any other intent (definitions, auto-definitions, vault
  configs, the lockfile, access-control records: grants, groups,
  delegations, server and enrollment tokens, integrations, the policy
  release), an intent not yet classed, or a content check that read a
  prefix or listing (`holdsRecordsUnder`, `keysIn`).

The section runs behind `ForwardedCommitGate`
(`src/serve/forwarded_commit_gate.ts`). Shared sections run together and an
exclusive one alone, first come first served, so a shared stream cannot
starve an exclusive commit. A shared section then holds the partition locks
(`PartitionLocks`, `src/infrastructure/datastore_v3/partition_locks.ts`) of
its own partition, of every partition its content check read, and of each
run id it is judged against across every workflow. Those are a first
record's id and a snapshot's, whose key names the run id alone. Serve's own
units take the same locks to append, a run's first record and snapshot
included, and an append inside a section runs under the locks it already
holds. Keys are taken in sorted order, so two holders never wait on each
other in a cycle.

Why this is the old global order where it matters:

- A held partition moves only by the section's own append, so per-partition
  order, `expectedSeq`, the landed lookup and idempotent retries are as
  before.
- Every fact a shared judgment reads beyond its locked partitions
  (definitions, grants, tokens, policy) is written only by an exclusive
  commit, which cannot run while a shared section holds the gate. A test
  pins that no shared intent can write a record a resolver reads.
- The fence is checked in the commit store's transaction, so a deposed
  leader's commit is refused whatever else is in flight.
- A recheck that reads a partition the section does not hold answers
  `content_changed`, and the client judges again.

**Catch-up in a section.** A shared section skips the catch-up when serve's
read model has applied every commit to its locked partitions and every
commit up to the commit store's `authorityCursor()`: the newest commit
that changes what others are judged against, from a forwarded section or
from serve's own unit. Otherwise it catches up first, as a section holding a
run-id lock always does: the run id is looked up across every workflow's
runs, which no partition check covers. An exclusive section
always catches up. So a revoke applies to every commit whose section starts
after the revoke lands. A serve-own write of access that lands while a
section is already judging is not seen by that section, as before: serve's
own units never took the forwarded lock.

**Spans.** The commit's request span carries the section's class, its lock
count and its lock wait; `swamp.serve.datastore.commit.locked_catch_up` says
whether the section was fresh. `swamp.datastore.v3.commit_store.fsync` and
`swamp.datastore.v3.outbox.prepare_fsync` count the commits and prepares each
fsync covered.

**Content checks** (`ForwardedContentAuthority`, swamp-club#3922). Serve
reads a checked put's bytes only once the caller is shown to possess every
chunk it names, so a refusal tells it nothing about content it may not read;
refusals name the field, never its value. It parses the content as the
repositories do, reads the record the put replaces from the read model (for
a move, the record the commit tombstones; for a rename, the old name's,
at its name's key or, when that misses, the one record of the old name that
declares the put's id and type, as adoption keeps a definition at its id
key; a same-named record of another type is never taken), and
applies, through the caller's audited decisions, what serve's handlers apply
to the same write. The checks the handlers share are one implementation
(`RequestAuthority`).

- **Identity** (`content_bindings.ts`): a definition, vault, auto-definition
  or evaluated file declares the name, id and type its intent and key name;
  an edit keeps the stored id and type. A create may not take an id a
  definition or workflow holds, or one that records (a behavior's data, a
  workflow's runs) are still stored under, nor a name another live definition
  holds (of any type, for a behavior, in either tier), except an
  auto-definition promoted to its own name: "The commit decides who owns a name"
  above, refused as `name-taken` and checked again under the name's lock. No
  grant lets a caller shadow an auto-definition any more (swamp-club#6580).
  The id checks run again under the lock; two creates of one name share the
  name's config partition, so its head orders them.
- **Behavior and workflow edits**: `write` on the result, `tag` for a retag
  or rename, and the expressions and steps the edit adds
  (`authorizeExpressionReferences`, `authorizeWorkflowEdit`); a create is an
  edit from nothing. No literal value for a sensitive global argument.
- **Vaults**: a valid, single-segment name on a create or rename, write on
  every name it touches as `vault.edit` decides it, the local_encryption key
  source left as serve sets it, no create over secrets serve still holds
  under the name. A local_encryption vault is renamed with `vault.edit`,
  which moves serve's secrets. Serve and each member keep their own
  local_encryption secrets, so a member's `vault edit` of one moves the
  checkout's secrets as a local edit does, saves through that request rather
  than forwarding commits, and moves them back if serve refuses; a forwarded
  rename's removal lands only after its rename-to.
- **Auto-definitions**: content of the shape direct execution writes, or
  changing only a stored one's global arguments, needs `run` and adoption's
  guards; any other content is an edit of the behavior. A copy carrying a
  named definition's id needs `run` on it.
- **Run records** (`judgeRunRecord`, swamp-club#4245): serve does not try to
  stop a member forging the record of a run they drive. It stops that forgery
  reaching anything outside their own run. What is in and out of scope, and why,
  is "Run records: the threat model" in `design/enablers/access-control.md`.
  What a forwarded record is held to:
  1. A run serve drives takes no forwarded record: a stored record with a
     triggering principal or an instance as owner refuses the put, whichever
     team node holds it, and a record cannot name an instance as owner.
  2. A decision equals one serve holds: the step's own in the stored record, or,
     on a step the stored workflow calls a child from, one in the stored record of
     the child it links to when that child links back. A record never creates or changes one. Only a retry
     clears one, back to `pending`, and a step holding one stays in the record.
     A decision missing the `client` or `decidedByUsername` serve holds still
     equals it, since an older binary strips fields it does not know.
     A run a member drives cannot wait for a signal, so a record names no new
     signal wait and carries no signal's outcome.
  3. Nothing a forwarded record says reaches serve's wait records. A first record
     cannot reuse a run id another workflow holds.
  4. Frozen: identity, log file; the triggering principal (only serve records
     one), parent, allowed vaults (a first record's stay within the workflow's
     list), initiator, plan and inherited expressions; the initiator's username
     (only serve records one; a record may drop it, which an older binary does,
     but never add or change it); what a waiting gate shows
     its approver, and its child link. The gate's freeze holds within one
     wait, not across a retry: a retry clears the decision and opens a new
     wait, which shows what the member's record says then.
  5. A run snapshot's bytes are frozen once written. The same bytes land, so a
     retried or replayed commit is not refused.
  6. Step keys are unique (#4046), so a record has one reading.
  7. Inputs, deferred and inherited expressions it adds are authorised as run
     inputs, vault references as vault reads, and step outputs must name what
     the step runs and data the caller may read: decided before the lock and
     again under it, so a grant revoked in between refuses the commit.
  8. A step start (`judgeRunStart`, swamp-club#4319) holds a job, a step and a
     start time and nothing else, is filed under its own digest, names the
     run its partition holds, and lands only beside a stored record that serve
     does not drive, read so the lock re-checks it. A reader that does not name
     `step-starts` in `x-swamp-datastore-features` is sent no start, and a
     commit of nothing else is left out of its catch-up whole.

- **Data**: a sensitive field's vault reference is one the caller may read,
  or may write under the key the data writer derives for the behavior's own
  records. A removal's put only lowers a latest marker to a stored version; a
  rename writes exactly the shape the repository's rename writes.

The content-derived decisions (`tag`, expression reads, vault reads) are made
before the forwarded lock, as serve's handlers make theirs before they save;
under the lock serve re-decides access, a run record's additions among it, and
checks that no record the content was judged against moved.

**Links are not followed on a report.** Where records are forwarded (a v3 serve or
a serve-mode checkout) a child is a parent's only if it links back. The path that
accepts a child with no back-link on what the parent's record says, for one saved by
an older binary, is off (`recordsAreForwarded`).

**Known limit.** A retry whose preparation fails restores the run from a snapshot
that still holds the cleared decision. That record is refused, since serve no
longer holds the decision, and the run stays `running` until it is recovered or
cancelled.

**Run control in a serve-mode checkout (swamp-club#4245).** `workflow approve`,
`reject` and `signal` go to serve's handlers, as `--server` does
(`SERVE_UPSTREAM_COMMANDS`), so they need serve to answer: an unreachable serve
is an error, never a local write. An offline decision cannot be serve's, so these
commands do not work offline. `workflow cancel --run` stays local for a run in
this checkout's run tracker and goes to serve for any other, since a member's pid
means nothing on another machine. Serve does not resume a run it does not drive:
approving one leaves it for its owner, and the reply says so (`ownerResumes`). A
member-driven run cannot wait for a signal: the checkout refuses such a workflow
before it starts, naming `--server`. `workflow waits` also goes to serve, whose
waits are the only ones a checkout can signal.

**Evaluations serve runs.** Serve runs `--last-evaluated` only with an
evaluation a commit with no forwarded principal wrote, which is serve's own
writer or a local one on the datastore (`EvaluationTrust`,
`src/infrastructure/datastore_v3/trusted_evaluations.ts`): the read model
records each live record's writer (schema 8), the principal of the forwarded
commit that put it or none, and an evaluation a forwarded commit wrote, or
whose writer is unknown (rows from before schema 8, a compacted base), is
refused with a request to evaluate on serve. The bytes parsed are the ones
whose writer was checked. A serve-mode checkout applies the same rule to its own
`--last-evaluated` (`checkLastEvaluation`): it replays only an evaluation with no
forwarded principal or its own member's, from the bytes it checked, and sets aside
one another member wrote and evaluates again. Failing to check refuses. Finding
none is reported as usual for a behavior; a workflow with no evaluation the
checkout can replay is refused with `evaluation_not_checked`, because the run
would otherwise read the unchecked repository copy. A run log is read and appended to only under the
repo's own run-log directories, whatever path a record holds.

**Proof of possession.** A commit may name a chunk only when one of these
holds:

- its bytes arrived and hashed in the same request;
- the caller uploaded it with `PUT chunks/{sha256}` within the GC grace
  window, as recorded in the upload ledger;
- a partition the caller may read already references it.

Otherwise the commit is refused (`chunk_not_provided`). Without this rule, a
caller who knew only a hash could commit a reference to it and then read the
bytes. `chunks/has` and `GET chunks/{sha256}` apply the same rule: an
unreadable chunk reads as missing.

**Deciding the rule** (swamp-club#4260). Serve pages through every
partition that references the chunk, 64 at a time in key order, until one
the caller may read vouches for it or they run out. The work is bounded per
request, not per chunk: one budget of 1,024 partition checks and 10,000
behavior definition commits read covers every chunk a request asks about,
so a `chunks/has` of 1,024 hashes costs no more than one read of a chunk
named by a thousand partitions. Each partition checked also costs a few
unbudgeted store reads (a page of keys, a partition head, the compaction
point, and one config partition's base records, a handful at most). A chunk
the budget cannot decide is not answered as missing:

- `GET chunks/{sha256}` answers 503 `chunk_access_undecided`, naming no
  partition. A caller who already knows the hash learns only that more
  partitions reference it than the partition budget covers, never its
  content. The commit budget gives no such answer: a definition's history
  that runs it out without a vouch is refused (404, as for a chunk nothing
  names), as a superseded chunk was before, so no history, padded with
  commits the caller may read or not, tells it whether guessed content is
  in it. Asking again hits the same limit, so the client reports a 503 as a
  refusal, not a chunk to wait for.
- `chunks/has` leaves the hash out. Only a writer asks, before it uploads,
  so it then carries or uploads the bytes, which vouch for themselves.
- A commit naming the chunk without carrying it is refused
  `chunk_not_provided`, and the client sends the bytes. A commit's
  possession checks get at least 64 partition checks per chunk it does not
  carry, the reach each chunk had before the budget, so a commit that landed
  then is never refused for the budget now; a commit names at most 1,024
  chunks it does not carry, which bounds them. The check under the
  forwarded-commit lock gets a budget of its own, bounding the work done
  while the lock is held.

`chunk_partitions` (`commits.db` schema 8, backfilled from `commits` and
`base_records`) records which partitions reference each chunk, for
`partitionsReferencing`. A chunk in a behavior's partition needs both `read`
on its data and on the behavior, since the partition holds both.

A whole partition (catch-up, and the partitions that vouch for a chunk) is
read as conservatively as its identity allows (`partitionReadAccessOf`). A
behavior definition's config partition names neither the behavior's type
nor its tags, since same-named definitions of several types share it, so it
is decided on a resource that carries neither: a deny conditioned on either
fails closed. An auto-definition's partition names neither its type nor its
name, so reading it needs admin.

A partition's identity alone cannot be as strict as the changes feed, which
decides each op: a control-plane definition can share its name, and so its
config partition, with an ordinary one (swamp-club#3938). So catch-up also
filters each commit of the page as the changes feed does (`head` still says
where the partition ends), and a behavior definition's config partition
vouches for a chunk only through records the caller may read: first a record
live in it now that names the chunk, decided by the type its key names
(`definitionRecordReadAccessOf`), then history, newest first: a stored
commit in it that names the chunk, decided as the changes feed and
`GET commits` decide that commit (`commitReadAccessOf`), or a compacted base
record that names it, decided as `GET base` decides that record
(`baseRecordReadAccessOf`). A control-plane or restricted type needs
`admin` either way. A chunk only an overwritten or deleted definition named
is still vouched for to a caller who may read the commit that named it, so
a member catching up past a superseded version gets its chunk
(swamp-club#4260). The live records are skipped, never waited on, while
serve's read model is still catching up (after a restart, a restore or a
takeover): the history decides alone, so an incomplete read model never
refuses a chunk by itself. A live chunk is vouched for through its record
whatever history sits in front of it, and only an old superseded version
can run the commit budget out, which refuses it. A compaction between the
commits and the base being read is decided again once, and undecided (never
missing) if the point moves twice.

**The compacted base** (swamp-club#4006). A checkout whose feed cursor is
below the compaction point loads the base instead of the commits, and serve
sends it per caller, never as a copy of its tables. `GET base` pages
`readCompactedBase` and keeps an entry only when the caller may read it:

- a record, and a file's ownership (by its owner partition), by its
  partition and key (`baseRecordReadAccessOf`), since a compacted record no
  longer carries the intent that wrote it. A behavior's data key needs read
  on its data, an output or evaluated definition read on the behavior, a
  config record what `definitionAccessOf` decides for the type its key
  names (a rename's key too), a run read on its workflow, an
  auto-definition what its op needs, the lockfile nothing. A behavior key no
  intent writes needs admin and both reads. The list always holds what
  `readAccessOf` needs of the op that wrote the key, so the base is never
  read more loosely than the feed
  (`commit_authorization_property_test.ts` checks this for every intent kind
  and key);
- a data name's versions, catalog rows and forward by read on the
  behavior's data (`baseDataReadAccessOf`);
- a partition in its own section when the caller may read it whole
  (`partitionReadAccessOf`), and otherwise just before the first entry of it
  the caller may read, once per request. Partitions are paged before
  records, so this is how a record of a partition the caller may read only
  part of (a behavior whose data it may read but not its outputs, a config
  partition same-named definitions share) arrives with its compacted seq.
  The entry carries each data name's version marks (its high-water mark and
  removed versions) from serve's partition as it stands now, when the caller
  may read its data: a mark only grows, so the copy never hands out a
  version serve already used, and its version history can show the gaps any
  follower shows.

The feed decides a whole commit and hides it when any of its ops is
unreadable. The base decides each record on its own, so a readable record a
hidden commit wrote reaches the caller and the rest of that commit does not.
That is the one difference, and it shows only what the caller may read.

Each request scans at most `MAX_BASE_SCAN` (10,000) entries, kept or
filtered, and `next` moves past filtered ones. A page holds entries of one
compaction point; when the point moves mid-request the page ends there, and
the next reports the new point. A token serve never handed out is `400
invalid_request`, and a partition read below its compacted seq answers `410`
with the partition's compacted `seq` beside the point, so a reader that holds
the base reads on after it.

**Uploading a chunk needs write access to its partition.** An upload spends
serve's storage and the caller's quota, so `PUT chunks/{sha256}` names the
partition it is for and needs that partition's least write access
(`partitionWriteAccessOf`): `run` on a behavior or a workflow, `write` on a
workflow or vault config, and `admin` for a behavior definition's partition
(it names no type), an auto-definition's, the lockfile and control-plane
behaviors. With no partition it needs `admin`. It is decided before anything
is reserved or read (`403 forbidden` otherwise); what a commit may name the
chunk for is decided on the commit.

The upload ledger (`src/infrastructure/datastore_v3/upload_ledger.ts`) lives
in memory and is bounded. It caps a principal's uploaded bytes no commit
references at 2 GiB, and its uploads no commit references at 20,000: once a
commit references a chunk, it stops counting toward both, and still holds
for a retried commit until its grace window ends. Every upload, a `PUT` or a
chunk a commit carries, is reserved before its bytes are read and recorded
once stored, and a reservation counts toward every cap from the moment it is
granted. Requests in flight together therefore cannot pass a cap, and a
commit refused after its content arrived cannot leave unbounded content
behind; a reservation never recorded is cancelled. The whole ledger holds at
most 200,000 entries and reservations. At that bound a reservation makes
room from the oldest entry a commit already references: a retry of that
commit is answered before proof of possession, and a new commit naming the
chunk carries it again unless a partition the caller may read vouches for
it; with none, from the oldest upload of the
principal holding the most unreferenced uploads, and when that is the caller
(or it ties), the caller is refused with `429 upload_quota_exceeded`. So one
principal's uploads never push out a lighter principal's. A restart forgets
the ledger, so a client uploads again.

**Memory and limits.** `storage/1` puts and gets whole chunks, so serve holds
at most one chunk (16 MiB) per request (a commit's carried chunks are
verified and staged one at a time), with at most 8 chunk requests per
principal in flight. A commit past those 8 waits for one of them, its chunk
bytes unread (up to 64 waiting, `MAX_QUEUED_COMMIT_INGESTS`; `429` past
that), so a member's parallel fan-out queues instead of being refused; a chunk
upload or download past them is still `429`. A waiting commit has already read
its envelope, so what one principal's commits pin is bounded by
`MAX_COMMITS_IN_FLIGHT` (72 open commit requests, each with an envelope of up
to 4 MiB), counted before any envelope is read and refused `429` past it. Streaming a chunk to storage without holding it needs a
streaming `storage/1`, which the S3 and GCS stores would implement too. The
other limits are constants, with no flags:

- an envelope of at most 4 MiB, read before anything else;
- `MAX_COMMIT_OPS` ops and 1,024 carried chunks per commit, and a body of
  at most 1 GiB; at most 1,024 named chunks it does not carry, since each is
  checked again in the commit's forwarded section. That cap is
  checked against the envelope's `chunks` before any carried chunk is read;
- pages of at most 1,000 commits;
- at most 10,000 feed rows scanned per changes request. The returned cursor
  moves past filtered rows, so a caller who may read nothing still advances.

**Replies.**

| Situation | Reply |
|---|---|
| The partition's head moved | `409 {code: stale_seq, seq}`: catch up and retry |
| A record the content was checked against changed | `409 {code: content_changed}`: check again and retry |
| A put's content is refused | `403 {code: forbidden, reason: content-refused, opIndex, message}` |
| An op's `expect` failed | `409 {code: precondition_failed, key, seq, changedBy, changedAt}`, worded like a rejected `git push` |
| A txnId landed as another commit | `409 txn_id_reused` |
| A named chunk is not stored | `409 {code: chunk_missing, missing}` |
| Fenced, or the lease lost | `409 datastore_v3_writer_fenced` |
| Storage unreachable, partly committed, or replication unconfirmed | `503` with the code `replicationErrorForClient` keeps |
| A cursor or seq below the compaction point | `410 {code: commits_compacted, point}`, with the partition's compacted `seq` for a partition read |
| A binding or authorisation refusal | `403 {code, reason, opIndex}` |
| A malformed envelope, op or chunk | `400`; an oversized one `413` |

A commit with no put or tombstone (serve's own lease commits) is shown in
the changes feed only to a caller who may read its partition.

`changedBy` is the principal of the newest of the last 200 commits that
touched the key (its writer's host when it has none). Any other failure is a
`500` with no detail. Each route is reported in spans under its template
(`src/serve/datastore_routes.ts`).

**Testing.**

- `integration/serve_datastore_api_test.ts` drives a port-0 server over a
  real v3 repository with an in-process client, covering commit, has, Range,
  catch-up, changes, stamping, every 409 shape, a hash mismatch, a hash-only
  reference, a plain-data grant, the policy reload and a non-v3 server.
- The mapped error codes are unit-tested in `src/serve/datastore_api_test.ts`.
- The lock routes are driven in `integration/serve_datastore_locks_test.ts`
  (authorisation, keys, TTLs, holder privacy, serve's own lock behind a
  lease); the leases' expiry, renewal, caps and shutdown are unit-tested in
  `src/serve/datastore_locks_test.ts`.
- The authoriser has unit tests for every intent kind and for each binding,
  plus a property test that no key of another aggregate binds.

When the CLI drives this API (the serve-upstream issue), its UAT should
cover three adversarial cases: a forged principal, a hash-only chunk
reference and a revoked grant.

The CLI's side, which drives this API, is "Team mode: the CLI's serve
upstream" below. Its UAT, including these three cases, belongs to the
team-mode UAT item (`p5-uat`).

#### Evaluated copies are kept by id

On format 3 a run writes its evaluated definition to
`definitions-evaluated/{type}/{id}.yaml` (swamp-club#6580). Serve lets one
partition own a key, so a copy kept under the name let whichever behavior wrote
it first stop every other behavior that later had the name. Format 2 keeps the
name.

Older versions kept the copy under the name, and still do. So after a run's data
has landed, a commit of its own removes the copies left under any name in this
behavior's partition:

- It is separate because serve refuses a whole commit when one op touches a key
  another partition owns, and that must not cost the run its data. A failure is a
  debug line, and the behavior's next run tries again.
- The file on disk goes first, and only if it declares this id. Stopped between
  the two, the record still stands, so the next run finishes.
- A run that has a copy to remove keeps its lease until the removal is done,
  rather than ending it with its last commit.

`--last-evaluated` takes the copy under the id, or the one under the behavior's
current name if that file declares the id. With both present it refuses and asks
for a new evaluation: nothing recorded says which is newer.

**Accepted limit.** A behavior is evaluated under one name by any version,
renamed, evaluated again by an older swamp, then renamed back: `--last-evaluated`
replays the first copy. One run on this version clears it
(`integration/evaluated_copy_direct_test.ts` holds the case as a fixed example).

### Team mode: the CLI's serve upstream (datastore rework Phase 5)

swamp-club#3985 makes a checkout write a v3 datastore through serve's
datastore API instead of its storage. A laptop or a CI job then holds a serve
token and no storage credentials. Everything above the datastore service is
unchanged: commands, output, the projection with real file paths, the catalog,
the outbox and the read model's catch-up.

**Terms.** A team member's checkout, one that writes a v3 datastore through
serve, is a **serve-mode checkout** in these design docs. User-facing text
(help, errors, the skill and the manual) says **team mode** and never uses the
design term.

**When it applies.** `resolveDatastoreForRepo` (`src/cli/repo_context.ts`)
picks serve mode when all three hold:

- the checkout's `.swamp.yaml` datastore says `format: 3`, which setup writes
  for every v3 datastore and clones carry, so a v2 datastore with a serve
  address for `--server` runs never changes. A `SWAMP_DATASTORE` override
  names a datastore to open directly, so it never takes serve mode
  (`markerSaysV3`);
- a serve address resolves as `--server` runs resolve it (`SWAMP_SERVE_URL`,
  `SWAMP_SERVER_URL`, then `serverAddress` in `.swamp.yaml`), but never from a
  [named profile](../primitives/serve.md#named-profiles): one that names another
  server sends the command there, as `--server` does;
- the command takes serve mode. `SERVE_UPSTREAM_COMMANDS`
  (`src/cli/serve_upstream.ts`) answers for every top-level command, and a
  rules test fails when a command has no row. `serve`, `worker`, `init`,
  `repo`, `doctor datastores` and the `datastore` family (except `type`) bind
  storage on purpose and keep today's path.

With no serve address, the path is exactly today's.

**Routing.** An address from the environment or `.swamp.yaml` used to send
every command with a `--server` flag to serve over its WebSocket API. In a
serve-mode checkout, the data-plane families (`SERVE_UPSTREAM_LOCAL_FAMILIES`:
`model`, `behavior`, `data`, `extension`, `workflow`, `vault`, `report`,
`summarise`) now run locally, with serve as the datastore's upstream
(`setImplicitServeRouting` in `src/cli/remote_run.ts`, set at startup). Only an
explicit `--server` still runs them on serve. `extension install` and `pull`
therefore install into the member's checkout, as without serve; the managed
lockfile change goes through serve like any config write, but serve does not
get the extension's files, so a step serve runs itself needs `extension pull
--server` (swamp-club#4281). The control plane (`access`, `audit`, `doctor`,
`datastore`, …) administers serve itself and keeps that routing, and so do
`workflow approve`, `reject`, `signal` and `waits` (`DECIDED_ON_SERVE`): a
decision on a run is serve's to make. Their `--server` and `--token` help say
so (`DECIDED_ON_SERVE_OPTION_TEXTS`), and `workflow cancel`'s `--server` help
names the run it sends to serve without the flag. A v2 checkout is unchanged.

**Tokens.** The token comes only from sources bound to the address:
`servers.json`'s entry for it, `SWAMP_SERVER_TOKEN` when `SWAMP_SERVER_URL`
names it (or, with `SWAMP_SERVER_URL` unset, when `SWAMP_SERVE_URL` does), and
`SWAMP_SERVER_TOKEN_FILE` only when an environment address names it. A
`serverAddress` in a cloned repository's `.swamp.yaml` never receives a token
that was meant for another server; when either variable is set but withheld and
no other source has a token, the CLI warns once and serve's 401 says why and how
to send it. A missing token sends
no header, so serve's 401 gives the `swamp auth server-login` hint, and
`--auth-mode none` works without one.

**The binding.** Serve mode is decided from `.swamp.yaml` before the config
resolves, so an extension datastore's type is never resolved or installed and
its provider is never built (`serveUpstreamRoot` in `resolveDatastoreConfig`).
Its credentials are never read. `bindV3ServeUpstream`
(`src/infrastructure/datastore_v3/serve_upstream_binding.ts`) binds the
checkout's local root. The format guard
records the config as v3 (`recordServeUpstreamFormat`); serve's `409
datastore_not_v3` stands in for the marker check. The checkout gets a local
root, `.swamp/_datastore_v3_copies/serve-<hash of address and namespace>`,
which the v3 helpers open as they open a filesystem datastore. The first
command to use the checkout creates the root; when two create it at once,
the one whose format marker loses the race uses the marker the other wrote
and finishes the setup (`adoptConcurrentMarker`, swamp-club#4253). It decides
from the look it took before creating the root: when that look found no
marker, a v3 marker found since is the other command's, however far that
command has got. `swamp datastore setup` still refuses a marker that appeared
meanwhile. When the marker the command finds is not yet whole, it refuses
with `datastore_v3_copy_setup_raced` (exit 75). Its locks are file locks under
the root, whatever the datastore's type (`setV3BucketLockRoot`). It holds:

- `commits.db`, a **follower copy** of serve's commit log;
- `serve_upstream.db`, serve-mode state: the changes-feed cursor and the head
  serve last reported per partition. It is a file of its own, so the commit
  store's schema is unchanged and a solo checkout never opens it;
- `_blobs/`, the chunk cache.

**One copy per checkout, reset when the token or its access changes.** Serve filters what
each caller may read, so a copy is one caller's view. `serve_upstream.db`
records a fingerprint of the token the copy was built with (its SHA-256, never
the token). Binding with another token resets the copy before anything
catches up from it (`resetCopyForCaller`), unless serve says the new token
acts as the principal the copy last heard from serve (swamp-club#4512): one
datastore request with the new token reads serve's principal header, even
on a refused page (never on a 401 or 403: a refused token vouches for no
principal), and a match restamps the fingerprint and keeps the copy;
no principal cached, no header, or no answer resets as before. The reset
runs under the root's writer lease,
which every writer of a serve-upstream checkout holds for its whole command
(such a copy never takes commit sections); a read-only
command takes it too, waiting up to the lock timeout and otherwise failing as
writer-busy:

1. An outbox that still holds entries refuses the switch
   (`datastore_v3_serve_copy_holds_unlanded`): they are the previous caller's
   writes, not yet settled with serve. A writing command with the previous
   token settles them.
2. The serve-mode state forgets its cursor, the feed anchor and serve's heads
   and is marked resetting, so a reset cut short runs again on the next bind.
3. `commits.db` and the outbox are removed, and the new fingerprint recorded.

The chunk cache stays: it is content-addressed, and only chunks the new copy's
commits name, which serve let this caller reference, are read from it.

A reset also gives the copy a new id (below), so the checkout's projection is
rebuilt from the new copy.

**Reset when the caller's read access changes** (swamp-club#4089). A member's
grants change more often than their token, and a copy built under old grants
goes stale both ways: a widened grant never brings back the compacted records
it now allows (they are in no commit to read again, and the base was loaded
under the old grants), and a narrowed grant leaves records the member may no
longer read in the copy and the checkout's files. So serve names the caller's
read access on every datastore API reply to an authenticated caller, refusals
included, in the `x-swamp-datastore-access` header:

- It is a SHA-256 over what decides the caller's reads
  (`GrantBasedAccessDecisionService.readAccessFingerprint`,
  `src/domain/access/read_access_fingerprint.ts`): the principal, the
  collectives and IdP groups it authenticated with, its groups in the policy
  snapshot, and every grant for those subjects that names `read` or `admin`
  (the only actions the read filter decides, and no other action implies
  either), reduced to the fields a decision reads (id, state, subject,
  effect, actions, selector, methods, condition) and sorted, and serve's
  restricted behavior types (`--restricted-model-types`), whose definitions
  only an admin may read: a restart with another list changes what a member
  may read without changing a grant. Control-plane types are code constants,
  so they change only with a release, which bumps the fingerprint's format.
  Other subjects' grants, timestamps, authorship and the snapshot's version
  are left out, so a reload that does not touch the caller keeps it. It is cached per caller
  for each snapshot. Serve takes it before it answers the request, so a
  reload while it answers shows as a change on the next reply (which resets
  the copy), never as the access of a copy filtered under the old grants.
  When it cannot be taken, the reply names none rather than failing.
- With `--auth-mode none` it is the constant `unrestricted`; a caller with no
  principal or policy gets `none`.

The client reads it on every reply after the log id check
(`ServeDatastoreClient.checkAccess`, `serveAccessCheck`), and
`serve_upstream.db` records two values: the access the copy was built under
(the first one a copy sees after it is made or reset) and the access serve
sent. Once serve sends one other than the built one, that mismatch sticks
until the copy is reset: the copy took that reply, so a later reply under the
built access (replicas that disagree, in turn) does not make it current again.
A value not shaped like a fingerprint is ignored. A different one does
not interrupt the command that sees it, since serve already filters its
replies: the command warns once that the next command rebuilds the copy (or,
within the cooldown below, that a later one does); a later command whose
binding already found the mismatch says why it waits instead.
The next command's binding then resets the copy as a token switch does
(`resetCopyForCaller`, `accessResetDue`), with these differences:

- **Unlanded writes wait.** An outbox that still holds entries defers the
  reset with a warning instead of refusing, since the member cannot return to
  the old grants to settle them. A writing command lands them as it would
  anyway, and the next command resets. An entry serve refuses with a 403 (a
  narrowing that took the caller's `write`) is dropped by recovery like any
  refused entry, so a refusal cannot hold the reset off for good; if an
  earlier attempt landed it, the next catch-up brings it back.
- **A busy checkout waits.** The reset takes the copy's writer lease without
  waiting: when another command of the checkout is writing, this command
  warns and reads the copy as it is, rather than waiting the lock timeout and
  failing as writer-busy. The first command after that writer finishes
  resets. A token switch still waits for the lease, since a copy built for
  another caller is never read.
- **A cooldown.** Serve replicas behind a load balancer hold their own policy
  snapshot and reload it separately, so while two disagree a member's replies
  name two fingerprints in turn. A change seen within
  `ACCESS_RESET_COOLDOWN_MS` (10 minutes) of the last reset for access only
  warns that the replicas may disagree; the first command after it resets if
  the access still differs. A reset recorded in the future (the clock moved
  back) holds nothing off. The cooldown applies to a narrowing too: one made
  within 10 minutes of an earlier reset for access (a grant widened, then
  narrowed again) leaves the records it revokes in the copy and the
  checkout's files until the cooldown ends. Serve filters every reply under
  the narrowed access meanwhile.

A serve too old to send the header leaves both values unrecorded, and the
copy behaves as before: only a token switch resets it. A copy that read the
feed before any access was recorded (made by an older swamp, or through such a
serve) records its build access as unknown when a fingerprint first arrives,
so it is rebuilt once rather than adopting access it was not built under. This is freshness,
not safety, so unlike the log id its absence is never refused. A grant change
therefore takes effect in the copy from the second command after it: the
first sees it, the second resets.

**A reset never loses another command's pages.** A read-only command catches
the copy up without the writer lease, so another command can reset the copy
while it pages the feed: its commits then went into the replaced
`commits.db`. Each `ServeUpstreamState` handle remembers the copy id it opened
under, and every write of the catch-up (the feed cursor and anchor, serve's
heads, a loaded base, the log id, the access seen) checks it in the same
transaction. The handle opens before the copy's `commits.db`, so the files a
command reads are never a newer copy's than the id it holds, and a handle
opened while another command is partway through a reset holds no id at all:
the files it opened may be the ones that reset removes. A copy reset since refuses them
(`datastore_v3_serve_copy_replaced`): the command fails and says to run it
again, and the new copy reads from the start.

A reset removes what a narrowed grant no longer allows from this checkout's
copy and files. Serve cannot reach copies made elsewhere before the
narrowing, such as another checkout of the same member that has not run a
command since, or files copied off the machine.

Resource attributes decide reads too: a behavior renamed under a name-pattern
grant, or a tag changed under a tag-conditioned grant. Those are content, not
access, so no access fingerprint can see them, and a copy keeps what it
already holds of such a behavior. Moving the copy aside loads it afresh.

**The projection follows the view.** The projection, the v3 catalog and the
read model's state are one per checkout, while the log they are built from
changes with the token, the serve address or namespace (another root), or a
switch between serve mode and the solo datastore. Built from one log and
caught up from another, a projection shows records the new view does not
hold, and its cursor is the other log's, so the new log's commits may never
apply. So the checkout records the view its projection was built from in
`checkout_view.json` in its read-model state directory: a serve root, the
copy's id, the token fingerprint and, once serve has named it, the
principal; or the solo datastore's path and namespace, with the marker's
`repoId` and the datastore's location (its path relative to the checkout when
it lies inside it, else its absolute path). Two serve views with a principal
each compare principals, so a rotated token of the same principal is the same
view; otherwise they compare fingerprints. Two serve copies compare their ids,
and their roots only when one has no id, so a copy moved with its checkout is
the same view. Two solo views with a `repoId` each compare it, the location
and the namespace, so moving or renaming the checkout keeps the view; a repo
whose marker has no `repoId` (very old) compares the datastore's path, and a
move rebuilds it once. A current view is rewritten when its record differs (a
moved root or path, a principal newly named, a solo record from before
`repoId` was kept), never rebuilt for it (swamp-club#4702). A solo record from
before `repoId` was kept lives in the checkout it describes, so one whose path
ends at the view's location inside the checkout is the same view: a checkout
moved before its first command under this swamp keeps its view too. A datastore
at the checkout's root, or outside it, has no such location and compares its
path. The copy's id is random, made with the copy's `serve_upstream.db`
(swamp-club#4049), so a copy moved aside and started afresh at the same root
is another view; every reset takes a new one (swamp-club#4089), so a reset for
a change of access, which keeps the token, is another view too. A view
recorded before copies had ids is rebuilt once.
`v3RepositoryFactoryConfig` opens the handle (after the copy is current) and,
before any recovery or catch-up, rebuilds the projection when the recorded
view differs or a rebuild did not finish (`alignCheckoutView`):

1. When the recorded view was a serve copy at another root, that copy's outbox
   must be empty, or the switch is refused with the same code: a writing
   command with the previous address, namespace and token settles it. A solo
   datastore's outbox is landed by any writer of that datastore, so it does
   not hold the switch.
2. The record is marked rebuilding.
3. `recoverInterruptedWriter(0)` on the new view's handle (its recover span
   says `entry: view_change`, as the others say `rebuilt`,
   `interrupted_writer` or `dropped_work`, with `path` and `boot_named`)
   clears the catalog,
   resets the read model's state, replays the new log and removes every
   projected file no commit owns; the run indexes are removed.
4. The new view is recorded.

It runs under the writer lease of the new view's datastore: a writer already
holds it, and a read-only command takes it, waiting up to the lock timeout,
since it must never read another view's projection. A writer keeps the lease
to its command's end, so the waiting reader also looks at the record between
tries and reads without the lease once it names the new view: the writer
holding the lease recorded it after its rebuild. On a solo datastore that
lease is datastore-wide, so the rebuild waits for any checkout's writer. The
rebuild only reads the commit log; it writes nothing but this checkout's
files, catalog and read-model state. A checkout with no view recorded keeps
its projection when it opens solo (every checkout from before this change)
and is rebuilt once when it opens through serve.

Known limits: the lease keeps writers out, not readers. A process of this
checkout already reading under the old view keeps its own handle on the old
`commits.db` (POSIX keeps a removed file for open handles), and its catch-up
can put the old view's files back into the projection. Two processes of one
checkout under different tokens or views at once are not supported. The read
model's `at-risk/` copies (swamp-club#3617) survive a rebuild, so they may
hold bytes of the previous view; no command reads them as records.

Known limits of a moved checkout (swamp-club#4702):

- A filesystem datastore with a replica keys its local copy by the hash of the
  datastore's path (`v3CommitsDbPath`, `v3_datastore.ts:296`). Moving the
  checkout keys a new copy: the next command restores it in full from the
  replica and starts a new lineage, and the old copy's directory is left in
  the checkout. Bucket datastores keep `commits.db` at the datastore's own
  path and member serve copies are keyed by server address and namespace, so
  neither is affected.
- The extension catalog keys bundled sources by absolute path
  (`bundle_freshness.ts:290`), so after a move every extension is bundled
  again once on the next load.
- A relative datastore path that points outside the checkout names another
  datastore once the checkout moves, so that view is rebuilt.

The registry (`serve_upstream_registry.ts`) tells the helpers the root's
upstream is serve. `v3ReplicaFor` answers none for it, so there is no restore,
lineage or Litestream sidecar. The local root's own lease serialises this
machine's processes; it is never the bucket's writer lease. The end-of-command
retention pass and closing compaction are skipped, because serve keeps the
datastore: a copy folding its own log at exit stalled every member's command
at once, since all copies cross the policy's threshold together
(swamp-club#4702). Until a copy follows serve's compaction point from serve's
base, a copy's `commits.db` grows with the log.

**Follower mode.** Serve filters single commits a caller may not read, so the
seqs a caller sees of a partition can have permanent holes. A store opened
with `follower: true` (`SqliteCommitStore`, `SqliteReadModel`, which only the
serve binding opens: a rules test pins it) appends through
`Partition.appendObserved`:

- it accepts any later seq;
- it leaves `expect`, `version-live` and `version-reused` to serve, which
  judged them against the commits the follower cannot see;
- it skips the local writer-fence check, because serve's commits carry serve's
  fences.

Duplicates, the partition rule and the fence ordering still hold. One file is
always opened in the same mode.

A follower appends to a partition it has not loaded without rebuilding it
(swamp-club#4631). For an observed commit, `appendObserved` refuses only a
duplicate txnId, a seq at or below the head, a fence below the highest fence,
a missing fence once one was seen, and a lease op below the lease fence. The
head row holds the seq and highest fence, the txnId index answers duplicates,
and the lease fence is the newest lease op replayed after the snapshot, else
the snapshot's own, which is what a rebuild reaches. The store judges the
commit from those in the append's transaction and writes the same rows. It
rebuilds only for a partition it already holds, a commit that makes a snapshot
due, or a body it cannot read. A command applying serve's commits to
partitions it never reads, such as another writer's busy behavior, then
appends each in a few milliseconds rather than a rebuild's hundreds. A property test holds the two paths to
the same results, rows and rebuilt state.

**Writing.** `createServeCommitSink` (`serve_commit_sink.ts`) is the outbox
sink over a commit store whose append forwards to serve, so the outbox still
makes each commit durable until it lands.

1. A commit is built on the higher of the copy's head and serve's recorded
   head.
2. `chunks/has` names what serve lacks. Those ride in the frame from the
   cache while they fit `MAX_INLINE_CARRIED_BYTES` (32 MiB, one budget for a
   whole batch) and 1,024 chunks; the rest go first as
   `PUT chunks/{sha256}?partition=`, `PUT_AHEAD_CONCURRENCY` (4) at once. A
   chunk's size is read from its cache file before any byte is, and one put
   ahead is sent from that file over node:http with its `Content-Length`
   (fetch sends a streamed body chunked, which the route refuses), so a large
   save never holds its chunks whole. Behind a proxy for serve, or with swamp's
   CA setting combined with `DENO_CERT` or `DENO_TLS_CA_STORE`, large saves
   upload through fetch as before and use the memory they did before. A batch
   of one that falls back to the single route reuses its `chunks/has` answer
   and its reads. No checkout upload ever omits the partition, so none needs
   `admin`.
3. The envelope carries `expectedSeq`, `txnId` and `ops` only.
4. On `{seq}`, or a duplicate's, the copy stores serve's stamped commit,
   never the one built locally: from the reply when its parent is the copy's
   head commit (a different parent is divergence, as a read would find), by
   reading the partition when the reply cannot say.
5. On `409 stale_seq`, serve's head is recorded and the partition read, and
   the unit builds the commit again on the new head under the same txnId (up
   to `SERVE_SEQ_GAP_ATTEMPTS`).
6. On `chunk_missing`, the named chunks are sent once more.
   A commit whose carried chunks serve answers with a 5xx failure (other than
   a may-land 503) is uploaded at most `CARRIED_SEND_ATTEMPTS` (3) times in one
   process, keyed by its txnId; later flushes fail it without sending, and the
   outbox keeps it for the next command. A flush holding such a commit goes on
   the single route, so the commits after it are not tried.

7. A flush's groups go as one `POST commits` when serve takes batches: in a
   round of distinct partitions in their order (run partitions last), each
   group appending under its own partition lock while one batch per sink is
   filled, so two batches never wait on each other's locks. Each commit's
   outcome is handled as its single send's would be, the landed ones taken
   into the copy together (in order within a partition); one serve did not try
   stays pending for the flush to decide, so a run commit is still held
   behind a refusal. The flush that closes a hold (a step's lock flush, a
   method run root's last checkpoint) names the command's lease, which serve
   ends with the batch; the hold stops renewing first, and `ServeLock` sends
   no `DELETE` for a lease serve ended.

`holdV3Writer` catches the copy up from serve before a command writes. A
changing `model method run` leaves it to its lock (`catchUpAtLock`), which
serve answers with the catch-up, for a copy that has read the feed: the lock
then applies the hold's offline rule (`goServeOfflineAt`), the run is judged
by the offline rules again once the lock is held, the feed watch holds its own
catch-up until the lock's applied and then reads only what is still missing,
and the run is refused if its name now resolves to another definition than
the locked one. A run that ends up taking no lock catches up first
(`catchUpDeferred`).

A catch-up under a lock takes on at most `LOCK_CATCH_UP_MAX_COMMITS` (128)
commits still to project, the copy's and the read model's together
(`serve_lock.ts`). A copy further behind, or behind serve's compaction,
releases the lock, catches up outside it (`catchUpBeforeLockAt`, which may go
offline by the hold's rule) and asks again, up to `LOCK_CATCH_UP_ROUNDS` (3)
times; after that the rest is caught up under the lock with a warning. The
feed watch keeps waiting through the rounds. A catch-up under the lock that
finds serve unreachable goes offline (`goServeOfflineAtLock`) only while an
explicit lease on the key is live by serve's clock less the skew; otherwise the
command exits 75 `datastore_v3_serve_unreachable`. Managed-config adoption plans first and catches up only
when it has something to commit.

**Model locks.** A checkout picks a behavior's next data version from its
own copy. Two machines' local file locks therefore let both pick the same
version: the second commit meets `409 stale_seq`, is rebuilt on the new head
with the same version numbers, and serve refuses it as `version-live`, after
the method's side effects have run. So in serve mode `createModelLock`,
`createWorkflowRunLock` and `acquireModelLocks`' per-model locks are serve's
own locks, held through its lock routes (`ServeLock`,
`src/infrastructure/datastore_v3/serve_lock.ts`; serve's side is
`DatastoreLockLeases`, `src/serve/datastore_locks.ts`). The global datastore
lock stays a local file lock.

One HTTP client per serve and token holds every lock of the process, apart
from the upload pool so a renewal never queues behind an upload; its pool
opens another connection when one is busy, so a long acquire wait or a stalled
renewal never holds up another lock's renewal.

These routes are the base model leases (`p5-leases`, swamp-club#4121) extend,
not a second mechanism beside them: a lease carries a fencing token that serve
checks on each commit the holder forwards, and a lapse cancels the holder's
run, on the same `locks` routes and the same lease records. "Fenced leases"
below describes them.

- **The lock.** A lease is the lock serve's own handlers take for the key
  (`createModelLock` or `createWorkflowRunLock` on serve's datastore), taken
  without waiting (`FileLock.tryAcquire`) and held for the caller until it is
  released, its TTL passes without a renewal, or serve shuts down
  (`dispose`, after the run drain). A checkout's work and serve's own runs on
  one behavior therefore exclude each other. One lease per key at most.
  Serve's own runs commit a behavior's writes before they release its lock,
  as a lease holder does (`commitBeforeRelease`, swamp-club#4578): a lease's
  floor holds committed versions only, so a version serve staged and left
  uncommitted past the release would be allocated again by the next holder.
- **The key.** `lockKey` is `data/{type}/{id}/.lock` or
  `workflow-run-claims/{runId}/.lock`, without a namespace (the route names
  it). It is parsed and made canonical before anything is decided: the type
  normalized, ids lowercase UUIDs, and a type holding a control character or
  a path character (`\`, `:`, `%`, …) refused. Anything else is `400`.
- **Authorisation.** What a write to the aggregate's partition needs at least
  (`partitionWriteAccessOf`), through serve's decision service with its audit
  on refusal: `run` on `model:<name>` (`admin` for a control-plane or
  `--restricted-model-types` type), and for a run's claim `run` on its
  workflow. A behavior or run serve does not know is decided on its id, so
  only a wildcard grant holds it. A renewal is authorised again, and a
  refused one ends the lease. Only the principal holding a lease renews or
  releases it; to anyone else it is `404`.
- **Bounds.** `ttlMs` between 5 s and 120 s (30 s by default); one request
  waits at serve at most 10 s (`waitMs`), so a waiting client asks again
  rather than polls; at most 256 leases per principal (`429
  too_many_leases`). The routes spend the data plane's bucket, like the others
  here.
- **Waiting order.** Callers waiting for one lock queue in arrival order:
  only the longest waiter tries the lock, a newcomer behind a queue is
  answered `lock_held` when its own wait ends rather than taking a freed lock
  first, and a lease ending wakes the next waiter at once. The retry
  interval still bounds each wait, for a lock that frees without a lease at
  serve ending.
- **Catch-up.** An acquire catches serve's read model up only when it is
  behind on the target's partition or on a commit that changes access (a
  run's claim, looked up across every workflow, always catches up). A
  renewal catches up only while serve has not applied a change of access: a
  lease lets nothing land, since every commit under it is authorised in its
  own section.
- **What a refusal tells.** `409 lock_held` says `heldBy`: `caller`
  (another command of the same principal), `other` (another principal) or
  `serve` (serve's own work), and, for a lease, `holder`: its principal,
  whether it is explicit, and when it ends. The caller has passed the lock's
  authorization, so it may take the lock and may know who holds it
  (swamp-club#4454). `swamp datastore lock status` on serve shows serve's
  process as the holder of every lease, as for its own runs.
- **Waiting that cannot help.** Serve advertises `lease-holder`; a client that
  sees it sends `budgetMs`, its whole remaining wait. When an explicit lease
  outlasts it, serve answers `lock_held` at once instead of long-polling; a
  renewing run lease is still waited for, so its release is caught at once.
  The client refuses an explicit lease that ends after its deadline by
  serve's clock after one ask, its own from another checkout included.
- **The client.** `ServeLock` asks with `waitMs` up to the time left (at most
  half the request timeout) until the lock timeout, then throws
  `LockTimeoutError`. It renews at a third of the TTL; a renewal serve
  answers `404` stops the heartbeat and logs that the lease expired. A lease
  granted late in its local window (serve held the request) gets one renewal
  ahead of the first tick (`earlyRenewalDelayMs`), early enough for its reply
  to land before the local deadline; it is never re-armed by a failed
  renewal, and any stop of the heartbeat cancels it. Release
  is idempotent, and a release serve cannot be told of is left to the TTL.
  `inspect` reports only this process's own hold, and `forceRelease` is
  always false: serve's locks are never broken from a checkout. Serve
  unreachable while acquiring is `ServeUnreachableError` (exit 75), before
  the command's action runs.
- **Its connections (swamp-club#5317).** A process keeps one HTTP connection
  per serve and CA (`sharedServeHttpFor`, a process-runtime slot), which every
  `ServeDatastoreClient` built without `ownConnection` shares: the datastore
  handle, short-lived probes and the lock's acquire and release, the
  requests a command waits on. A client's `close` leaves it open; the
  datastore teardown closes it last, after the dropped-work replay and the
  releases. Heartbeat renewals keep a connection of their own, opened by the
  first renewal, so a renewal never waits behind another request's upload;
  an explicit lease's adoption renews on it too, bounded by its own response
  deadline. A connection is retired after a transport failure or a 503 from
  a node not serving; a 503 naming a landed, unconfirmed commit's seq keeps
  it for the re-send. Binding a checkout to serve starts an unread
  `GET /health` on the shared connection while the copy opens, unless the
  checkout is offline; it is never awaited ahead of a real request, and the
  teardown aborts and awaits it. A far member then pays one handshake per
  command instead of one per client. Lock acquisition reports its local work
  as spans: `lock.adopt`, `lock.release_dead`, `lock.record_lease` and
  `lock.settle` (with `lock.catch_up` and `lock.hydrate`, the latter
  counting owed and hydrated files and a budget that ran out), and the
  acquire's asks, backoff and catch-up rounds as attributes.
- **A dead command's lease.** Each command lease is recorded under the
  datastore root (`command_leases/`: lease id, key, serve, caller fingerprint
  and the process identity the writer marker uses) until its release. Before
  asking for a lock, a command releases each recorded lease on the key, for
  its caller at its serve, whose process is gone from this host
  (`judgeRecordedProcess`: exited, a zombie, or its pid reused; a frozen
  process is alive, and one on another host or boot unknown), then asks as
  usual: the new lease's fence is above the dead one's, and its TTL is never
  waited out. Explicit leases are never recorded.
- **Catch-up under the lock.** Once the lease is taken, every handle the
  process opened on the copy catches up from serve, read model included
  (`catchUpV3HandlesAt`), before `acquire` resolves, bounded as above;
  `holdV3Writer`'s catch-up ran before the lock was taken. The work under the lock therefore
  allocates versions after every version another machine wrote.
- **Held until the commit lands.** `model method run` releases its locks in
  `runCommandInRootUnit` after the root unit has ended, and the root's commit
  appends through the serve sink, which forwards it and waits for serve's
  `{seq}`. The lock is therefore held until the commit is at serve. A commit
  left in the outbox (the connection lost after the request may have reached
  serve) is re-sent by a later recovery outside any lock.

**Fenced leases** (swamp-club#4121). A checkout asks for a lease with
`fenced: true`; an older serve ignores the field and grants an unfenced lease,
which behaves as above.

- **The fence.** Read under the lock: one above the partition's lease fence
  (`Partition.leaseFence`, which only lease ops raise) and every fence this
  leader issued for the key, so a lease never reuses a fence, across a
  takeover too. A behavior's lease covers its partition
  (`model--{type}--{id}`), a run's claim the run's (`lockTargetOfPartition`).
- **The floor.** A behavior's lease also returns each data name's high-water
  mark and removed versions (`SqliteCommitStore.leaseMarks`), even to a
  caller with `run` but no `read` on the data: names and numbers, never
  content. The holder registers the lease (`serve_lease_registry.ts`) and its
  unit allocates above the floor (the serve sink's `dataHighWater`), so a
  version written by a commit its copy never saw is not picked again. Each
  commit that lands under the lease raises its floor, in the process and in
  an explicit lease's record, by the versions it recorded: a caller without
  `read` never sees its own commits in its copy either. The floor is not
  paged: the client reads a granted lease under the page cap
  (`SERVE_LEASE_REPLY_MAX_BYTES`, the cap the compacted base sends the same
  names under), not the small reply cap, and `leaseMarks` reads the names
  (`Partition.dataNameMarks`) without building a partition snapshot
  (swamp-club#4166).
- **The commit.** The envelope names the lease by id (`lease`), never its
  fence; a client's commit carrying a lease op is still refused. Under the
  forwarded lock serve judges it: a named lease must be live, fenced, the
  caller's and cover exactly this partition, and a partition a live fenced
  lease covers takes only commits that name it. A run's claim is the
  exception: it is held only for a load, decision and save while the run's
  owner checkpoints its record throughout, so a claim refuses no unleased
  commit. Serve then stamps a lease op
  (`holder` the lease id, `fence` its fence) after the client's ops; a retry
  is compared without it. Anything else is `409 commit_lease-lost`, which
  never says whose lease holds the partition. Partitions no fenced lease
  covers keep the rules above. A command's lease is the leader's memory, so
  a crashed leader's end with it, while one that stops cleanly hands them to
  the next; an explicit lease is kept across either ("Leases kept across a
  takeover" below). The partition's lease fence is the durable
  backstop.
- **Older readers.** A swamp before #4121 judges a lease op's fence against
  the writer fence and would refuse the commit. Every request names what the
  client's copy understands (`x-swamp-datastore-features: lease-ops`), and
  serve leaves lease ops out of the commits it sends a client that does not
  name it, so that client reads exactly what its own rules accept. The
  `commits.subscribe` feed applies the same rule to the features its
  subscribe payload names (swamp-club#4168); a follower names `lease-ops`.
  Serve's lease op does not count toward `MAX_COMMIT_OPS`: a writer fills a
  commit before it knows whether serve will add one.
- **A lapse.** The holder measures the lease from its last renewal on its
  own monotonic clock. A renewal serve answers `404` or `403`, or none
  before that deadline, lapses the lease: `ServeLock`'s `onLost` fires once,
  the lease leaves the registry, and `acquireModelLocks`' `leaseLost` aborts.
  `model method run` aborts its run with the lapse as the cancel cause; a CLI
  `workflow run` or `resume` aborts the run's signal, which a step on a
  worker follows. A commit sent naming the lease after it ended is refused;
  writes staged before the lapse and flushed after it name no lease, and
  land only if no other lease covers the partition, under the seq and
  version checks. A
  workflow step under a lease at serve checkpoints its writes before it
  releases the lock, so they reach serve naming the lease.
- **Lock status.** `GET locks?prefix=` lists the leases serve holds on locks
  the caller could take, each decided without a refusal audit: `lockKey`,
  `heldBy` (`caller` or `other`), `expiresAt` and `holder` (principal and
  whether it is explicit), at most 512 with
  `truncated` past it. A follower refuses it: leases are the leader's.
  `swamp datastore lock status` in a serve-mode checkout reports them as
  `serve_lease` events, and nothing else: it binds no storage and needs no
  datastore extension, its datastore-wide lock is reported not held (serve
  orders a member's writes per behavior), and a serve it cannot reach fails
  the command (swamp-club#4281).
- **Explicit leases.** `swamp model lease acquire <behavior> --for
  <duration>` (and `release`, `status`; `swamp behavior lease` too) takes a
  fenced lease for a command's TTL, records it, then renews it with `holdMs`
  (5 s to 24 h, `MAX_HOLD_MS`, swamp-club#4195: long enough to check a lease
  out before working offline), which makes it explicit: serve holds it for
  its hold between renewals. A reply lost on the way strands the lease for
  the short TTL only; acquiring again changes the hold. The checkout records it in its local root
  (`model_leases.json`, `explicit_model_leases.ts`). Every command renews it
  when it binds serve and registers it, so each of its commits to the
  behavior names the lease. A
  lease whose renewal fails (a serve blip) is registered from the record,
  unconfirmed (swamp-club#4167): serve, never the record, decides whether
  it is live, and a commit serve refuses as `lease-lost` under an
  unconfirmed lease is sent again under no lease, as an outbox recovery
  is. A commit refused under a lease serve renewed or granted is the
  caller's. A
  command that takes the behavior's lock adopts it under a lock local to the
  checkout instead of asking again, leaving it held when it ends. A lease
  no command renews within its hold lapses at serve. It ends on `release` or once its hold passes unrenewed.
- **Leases kept across a takeover** (swamp-club#4195). The leader keeps
  every explicit lease in the shared control plane
  (`control_plane_lease_store.ts`, `persisted_lease.ts`); a command's lease
  is recorded only when its leader stops cleanly ("Command leases handed
  over" below). Each leader writes under its own prefix,
  `leases/<leaderFence>/<sha256 of the lock key>`, named by its writer-lease
  fence. A record holds the lease's id, lock key, principal, fence and
  hold, the hold left when it was written and the writing leader's time:
  never a deadline another node's clock judges alone.
  - Written on acquire (a record that cannot be written refuses the lease,
    `503 lease_not_kept`), rewritten on renew (a failed write keeps the
    lease and is logged), deleted on release, expiry and forced release.
    Shutdown (`dispose`, a lost lead) never writes or deletes one of these
    records, so a leader stopping after a takeover leaves its successor's records alone.
  - A leader adopts (`DatastoreLockLeases.adopt`) at boot, before serve
    listens, and on every later takeover in `onLead`. It reads the highest
    complete prefix at or below its own fence (prefixes compared as
    numbers; complete means its `complete` marker is there), copies every
    record under its own prefix, writes its own marker, then deletes the
    lower prefixes, marker first; an expired record is removed from its
    own prefix as it is adopted. A crash before the marker leaves a prefix
    the next leader skips. A leader deposed before it noticed writes into
    its own prefix, which no later leader reads. A store that fails during
    adoption is tried again with backoff, lease requests waiting meanwhile:
    never served with leases left unadopted.
  - While a kept lease is not adopted, serve's own runs do not take its
    key's lock: they lock apart from the lease API, so each waits at the
    own-lock gate (`own_lock_gate.ts`, `DatastoreLockLeases.whenAdopted`)
    for that key, every key while the kept leases cannot be read, and gets
    a lock timeout if it is still pending when the lock wait ends. A run
    never runs on a behavior someone still holds a kept lease on.
  - An adopted lease takes the node's local lock for its key, keeps its id,
    principal, fence and hold, and ends when its hold left passes, with
    `WRITER_LEASE_CLOCK_SKEW_MS` allowed in the holder's favour. A lease
    whose partition fence is already above its own was superseded and is
    dropped. One whose local lock cannot be taken yet (a run of the
    leader before, not past its TTL) keeps its record: adoption is tried
    again with backoff until the lock frees or the lease expires, never
    costing its holder the lease.
  - Until a kept lease is adopted, every write to its key answers `503
    serve_not_leader`: a commit to the partition it covers, a lease
    request or forced release on it, a quarantine accept of a change to
    it, and the renewal or release of that kept lease. No caller takes
    an adopted key first; the holder's renewal then finds its lease, and
    `fencedLeaseOn` refuses another caller's unleased commit as before the
    takeover. Writes to every other key go on (swamp-club#4258), so a kept
    lease whose lock a run of the leader before still holds stalls only
    its own key while adoption retries. While the kept leases cannot be
    listed, any key may hold one, and every write waits. A retry of the
    adoption never holds back a key this leader already holds under its
    record's own lease id, such as a lease granted while adopting. The
    lease listing
    (`GET locks`) waits for the whole adoption, since until then it would
    leave out the leases not adopted yet. A commit is judged again under
    the forwarded-commit lock, where its lease is decided, and so is an
    accepted quarantined change.
  - **Command leases handed over.** A planned restart or takeover does not
    cancel a member's running method. A leader that stops writes one record,
    `leases/<leaderFence>/handover` (`command_lease_handover.ts`), naming
    every fenced command lease it holds: id, lock key, principal, fence,
    TTL, time left and the lock request it was granted for.
    - Stopping has two steps. When the drain ends, no lease is granted or
      adopted any more, but members go on renewing and releasing. Once the
      listener has closed, and with the writer lease still held, the record
      is written and the leases end here. A node whose writer lease is not
      confirmed writes nothing: a successor may lead already. The record
      goes under the fence the node adopted at, since a fence moved in place
      has no `complete` marker. A failed write is logged, and those commands
      are cancelled as after a crash.
    - The next leader copies the record with the explicit leases, before its
      marker, and reads it once per lead, so a retry never brings back a
      lease that ended meanwhile. A lease keeps its id, principal and fence,
      and ends when its time left passes, with `WRITER_LEASE_CLOCK_SKEW_MS`
      allowed. That allowance is never written to a record, so it does not
      add up over several restarts. An explicit lease on the same key wins.
    - The first pass tries each local lock once, so one busy lock costs no
      other lease its few seconds. The record is removed only when every
      lease in it is settled and a TTL record covers those adopted, so a
      crash at any point leaves the next leader one of the two. A leader
      stopping before then hands the unsettled ones on.
    - A node from before this skips the record, and cancels the runs as it
      always did.
    - The member sends a failed renewal again after 500 ms instead of at the
      next interval, up to its unchanged local deadline, about 9 s after its
      last granted renewal with a 10 s lease. A restart or takeover longer
      than that still cancels the run. A method that ends while a single
      serve is down saves once serve is back (see **A save refused a
      connection**). It sends a failed release again for
      up to 5 s, shared by all of a command's locks, and drops its record of
      the lease only once serve confirms, so the checkout's next command
      frees one left behind.
  - **Takeover grace** (swamp-club#5237). A crashed leader hands no command
    lease over, and a leader deposed while partitioned could still have a
    holder working under one. Only a serve node peers can reach (one with an advertised or
    reachable listener address, which a team needs to forward writes) takes
    part; a node bound to a wildcard or loopback address serves alone and
    is unchanged. Before it grants or renews a command lease, such a leader
    makes sure a record at `command-lease-ttls/<writer fence>` in the control
    plane, under the fence current at that moment, covers that TTL and every
    command lease it still holds, writing one (with its address) if not; it
    checks the record, the fence and that its writer lease is confirmed
    again just before the grant or the extension, and otherwise answers the
    retryable `503 serve_not_leader` (a renewal keeps its lease, unextended).
    A lease retaken in place at a new fence, which leaves the process
    leading without adopting again, or a new lead, therefore records again
    under the new fence before any further grant, so no live lease is ever
    covered only by the record of a fence that has passed. A new leader
    reads the records at or below its fence before it adopts, and until
    its lead time plus the longest TTL another
    node's term recorded (or a predecessor's own grace, carried in its
    record as `graceUntil`, plus `WRITER_LEASE_CLOCK_SKEW_MS`) it answers
    `POST locks` with `503 serve_not_leader`, a `Retry-After` and
    `x-swamp-datastore-lock-grace-ms` (the grace left, which a member's
    lock request waits out at once; no other refusal carries it), and
    serve's own runs wait at the own-lock gate. Commits, renewals, releases
    and the lease listing are not held. A term that granted no command
    lease records 0, and a node's own earlier terms (a restart) count for
    nothing, so a single node, or the first leader of a datastore, waits
    for nothing. At a takeover only, a serve that led without a record
    (`leases/<fence>/complete` with no TTL record: the first takeover after
    an upgrade) or records that cannot be read cost the longest TTL,
    120 s; serve's own runs whose lock wait is shorter fail with a lock
    timeout then, as during a slow adoption. A record carries the longest
    TTL a command lease that may still be live has: when a longer lease
    ends, the leader lowers it to that, never below swamp's own command
    lease TTL (`SWAMP_COMMAND_LEASE_TTL_MS`, 10 s), lowering what it
    counts as recorded before it writes, so a longer grant meanwhile
    raises the record first (swamp-club#5332). One long lease, an older
    member's 30 s or an API caller's 120 s, so costs a successor its grace
    only while it could be held, and a command lease renewed to a shorter
    TTL keeps its later expiry, which the record goes on covering. A member
    asks 30 s with `teamTtlMs` 10 s beside it; only a serve that takes part
    in the grace grants the 10 s, so a serve running alone keeps 30 s
    leases, and an older serve ignores the field. With the 10 s leases the
    grace is 10 s. The trade: a member renews every 3.3 s and lapses its
    lease about 9 s after its last granted renewal, so a leader stalled,
    or refusing renewals while its writer lease is unconfirmed, for longer
    than that ends the member's command retryably. A grant names
    `waitedMs`, how long serve held the request before the lease started
    (its own monotonic clock), and the member counts its deadline from its
    send plus that, never more than has passed locally, so a contended lock
    granted late in a long-polled request is not lapsed on arrival.
- **Forced release** (swamp-club#4195). Without `--behavior`, `swamp
  datastore lock release --force` on a serve-mode checkout releases nothing
  (`released: false`, `no lock held`): serve's writer lease is serve's, and a
  member ends its own leases with `model lease release` (swamp-club#4281).
  `swamp datastore lock release
  --force --behavior <type/id>` on a serve-mode checkout asks serve to end
  the explicit lease on that behavior, whoever holds it (`DELETE locks`
  with `{lockKey}`, `admin` only). Its record is deleted; no fence is
  raised: serve already answers `commit_lease-lost` to any commit naming an
  ended lease, so the absent holder's queued work is later sent under no
  lease and rebased, never applied over newer data. If the record cannot
  be removed (three tries), the lease has still ended at serve, but a
  takeover could adopt it again: serve answers 503
  `lease_record_not_removed` (audited as a failure), the CLI exits 75, and
  forcing the release again removes the leftover record. `swamp datastore
  status --server` lists the explicit leases the node holds
  (`explicitLeases`: lock key, holder, expiry), for admins; a follower
  holds none.

`integration/serve_upstream_lock_test.ts` runs two checkouts, each in a
Worker as a machine of its own, saving ten versions each of one behavior's
data at once under its lock, and a checkout's saves interleaved with serve's
own: every version lands, numbered 1 to N. With the serve lock replaced by the
local one both fail with `version-live`, as the live test did.

**Catch-up.** `ServeCatchUp` (`serve_catch_up.ts`) pages `GET changes` from
the stored cursor and appends each commit verbatim. The anchor is checked
before any page is applied: by serve with the first page (or with a lock's
page) where it answers a verdict, by its own partition read otherwise. A page
a lock delivered is used whole while the copy still stands where it was asked
from; when the feed watch moved the copy meanwhile, the rest of the page is
applied only if the page holds the copy's own anchor commit at the copy's
cursor, which checks the anchor as serve would, and is read again otherwise
(swamp-club#4574). A page that follows on from every partition's head with no
gap is appended back to back, so the commit store commits it in shared
transactions of up to 64 commits; a gap takes the in-order path. The feed
watch's catch-up is aborted when the watch stops, and the stop waits at most
500 ms for it, as the read model's close does for its queue: a catch-up still
writing is left to finish, the stores close once it settles, and the next
command catches up what it did not. The cursor moves only once
a page is in the copy, so a crash between the two re-reads a page, whose
commits are then duplicates. Until a catch-up has applied the feed's last page
once, the copy holds only part of the datastore: `first_read_done` in the state
file says whether it has, and a copy without it is neither read while serve does
not answer nor taken offline. When a commit arrives past the copy's head + 1,
the partition is read from serve first (`partitions/{p}/commits?after=`). That
brings back commits hidden from the caller before a grant changed, and records
serve's head. A page that is filtered to nothing still moves on by the limit
it was read at, because serve's own log has no holes.

**Bounded commit pages** (swamp-club#6310). Serve reads, checks and serializes a
whole page of commits before its reply starts, and a member waits a fixed 10 s
for that start (**A node that stops answering** below), so a page is bounded by
the work it takes and not only by its commit count. `GET changes` ends a page,
with `more: true`, before the commit that takes its JSON past
`MAX_COMMIT_PAGE_BYTES` (8 MiB) or once it has worked for
`COMMIT_PAGE_BUDGET_MS` (2 s), which also bounds a page for a caller who may
read little of it. It always reads at least one commit, so the cursor moves. It
reads the store a few commits at a time and ends the page if the store's file is
replaced between two reads. `GET partitions/{p}/commits` is bounded the same way
only for a caller that sends `bounded=1`: an older member moves on by the limit
it asked for and would skip what a shorter page left out. The read that decides
whether a write landed (`serveCommitOf`) never sends it, because moving past
commits hidden from the caller would take them for absent.

**Catching up past compaction** (swamp-club#4006). A feed read that serve
answers `410` (a fresh copy of a compacted datastore, or one left behind the
point) loads serve's base, and the feed then reads on from the point. One
load of a copy runs at a time: in a process by a chain per copy, across
processes under the copy's writer lease (which a writing command already
holds, and a read-only one takes for the load). A load that gets the lease
after another command loaded a base covering serve's point does nothing.

1. Any `base_staging-*.db` a cut-off load left is removed, and the base is
   paged into a staging file of its own beside the copy
   (`ObservedBaseStaging`), each page in one transaction. Every reply is checked as the feed's are: the log id
   first, then each entry's shape and namespace (`observedBaseEntryFromJSON`),
   under the page byte limit, asked again at half the entries when too large.
2. Pages of two compaction points are parts of two bases: the load starts
   again, at most three times, then fails for this command.
3. `installObservedBase` (follower stores only) finishes the staging file and
   installs it in one write transaction, as a restore installs a file: each
   partition's head at its compacted seq with a snapshot there, built from
   its records, versions and serve's marks; the compaction point the higher
   of serve's and the copy's last cursor plus one, so base ownership marks
   sort before every later append and a read model at any older cursor loads
   the base; the file's own rows (log id, writer fence, owner) carried over.
   A staging file gone from its path is refused, never installed as an
   empty store.
4. Only then does `serve_upstream.db` record the load (`recordBaseLoaded`):
   the cursor at exactly serve's point (the install replaced every commit
   the copy held, so the feed reads those past the point again), the anchor
   forgotten (a compacted commit cannot be asked for), the base's point,
   each compacted seq a head serve reported. A feed page applied under
   another base point (another process loaded a base meanwhile) does not
   move the cursor; the feed reads on from the base's.

A load cut off before the install leaves the copy as it was and only the
staging file, which the next load removes. One cut off between the install
and the record leaves the cursor below the point, so the next catch-up meets
the `410` and loads again: a half-loaded copy never reads as current. The
load writes only the copy, under the copy's own lease, never the
datastore's writer lease or a direct writer's hold, so a claimed datastore
(swamp-club#4063) loads as any other.
The log id and the anchor of the next page applied guard the copy as before.
A serve with no base route answers `404`, and the copy keeps the
`commits_compacted` refusal.

A partition read (a write's catch-up, or a gap in the feed) that meets a
partition compacted past the copy's head reads on from the compacted seq
`410` names only when the base the copy loaded covers serve's point: that
base held what was compacted, and a partition it held nothing of was one
this caller could not read. Otherwise (no base loaded, or serve compacted
again since) the copy loads the base first, so commits compacted away are
read only from a base, never skipped.

**One serve's log.** The copy is keyed only by address and namespace. Its
cursor is a position in one serve's log, so swamp-club#4049 checks that
whatever answers at the address still serves that log. Without the check, a
serve re-pointed at another bucket, a fresh deployment, or one restored from
an older backup mixed silently into the copy. Two checks cover the two ways
that happens.

- **The log id: another log.** `commits.db` holds a random id for its log,
  minted when the log is created (schema 9, minted by the migration for an
  existing log). It moves with the log, so a failover, a Litestream restore
  and a restore from backup keep it, while a fresh deployment or another
  bucket has another. Serve sends it on every datastore API reply to an
  authenticated caller, refusals included, in the `x-swamp-datastore-log`
  header. It says nothing of the log's content, so it goes to every caller,
  whatever its grants.
  - The copy records the first id serve names in `serve_upstream.db`.
  - Every later reply is checked before it is read (`serveLogCheck`, on the
    copy's serve client). Another id is refused, before anything is applied
    or sent on.
  - A success that names no id comes from a serve too old to send one. It is
    refused with `serve_upstream_upgrade_required`, never left unchecked.
  - A copy from before log ids records the first id it sees, and the anchor
    checks below guard that first contact.
  - A reset, to another token or for a change of access, clears the recorded
    id with the rest of the copy.
  - Only a log id can tell a moved serve from a revoked grant. Serve answers
    404 both for a partition the caller may no longer read and for one it
    has never heard of, and after a move, every partition of the old log is
    one the new serve has never heard of.
- **The feed anchor and partition head: the same log rolled back.** A
  restore of the log to an earlier point keeps its id, so these checks catch
  it.
  - Each applied page records its last commit's identity (namespace,
    partition, seq, `txnId`) beside the cursor in `serve_upstream.db`.
    Before every feed catch-up, serve is asked for the commit at that
    position (`partitions/{p}/commits?after=seq-1`, limit 1).
  - A partition catch-up, on a write's stale seq or when a recovery looks
    for a commit, reads from the copy's head commit (`after=head-1`) in its
    first request and compares that commit's `txnId`. This catches a log
    restored behind the copy in one partition, where the feed anchor's
    partition is still intact.
- **A follower behind the copy.** Every partition read names the seq the
  copy holds in that partition (`held`). A team follower whose own copy
  holds less, as a node restarted after a takeover does until its leader
  feed catches it up, waits for its feed (`FollowerFeed.caughtUp`, bounded
  by the feed barrier). The wait asks the leader for its head after the read
  arrived, never sharing an ask made before it: that head may predate a
  commit the copy holds. Reads that arrive while one ask is in flight share
  the next. If the follower is still behind and its feed is live or was
  within the last 30 seconds, it refuses with a `503` `serve_follower_behind`
  and `Retry-After: 1` (`ServeFollowerBehindError`, exit 75: nothing
  changed, retry). It never answers with a head that reads as a rewind. A
  follower that holds the head its leader named answers as the leader would,
  so a log genuinely behind the copy is still refused below. A follower with
  no leader feed, or one whose feed has not been live for 30 seconds (its
  leader stopped, or a node just deposed), cannot tell catching up from such
  a log, so it refuses the same way: it answers once it follows a live leader
  again or leads itself, and either then reports a real rewind as diverged
  (swamp-club#4559 reversed swamp-club#4254's rule that it answered as
  before). A read that names no `held` (from a CLI before it) is answered as
  before.
- **Repaired** (swamp-club#4581, F43). A copy refused as `behind` or
  `other-commit` first re-sends its outbox, then re-reads the answering
  node's partition from the start. Only when that fresh head is past the
  diverged seq does it repair: commits the leader holds under the same txnId
  are read back at the leader's seq, and another writer's commits the leader
  lacks are dropped; a commit this checkout landed that the leader lacks is
  a lost acknowledged write and fails as `serve_acknowledged_commit_lost`,
  dropping nothing. The drop and the feed reset are recorded in a durable
  repair note before anything changes, so an interrupted repair finishes on
  the next catch-up. A `behind` copy during the seconds after a takeover is
  never repaired: the leader's head is not yet past it.
- **The read model after a repair** (swamp-club#5127). The note also keeps
  what the dropped commits touched: their record keys, data names and lowest
  feed position. The read model rolls only that partition back to the copy's
  kept head, in one lock section, where it used to rebuild in full:
  - In one state transaction it sets the partition's applied seq, and puts
    back the touched keys' live records and file ownership and the touched
    names' versions. Ownership is `decideFile` folded over the base row a
    replay loads and then the partition's kept ops on the key, in feed
    order. Owed and unreadable rows the dropped commits left go too.
  - It then puts the touched keys' files back, re-projects the touched names'
    catalog rows, and tells the run indexes those records changed. Serve's
    replacement commits arrive by the next catch-up, and a copy never reuses
    a dropped commit's position, so they land past the read model's cursor.
  - The transaction leaves a marker until the files and catalog are done. A
    lock section that finds the marker resets and replays every commit, so a
    repair cut short is never read half done. The noted repair then runs
    again, finds the state reset, and rebuilds in full.
  - It rebuilds the whole read model, as before, whenever the rollback
    cannot be shown to equal an in-order replay. Each case is recorded on
    the `readmodel.repair_partition` span:
    - a partition other than a model's or a run's, since config partitions
      share keys across renames;
    - a touched key outside the partition's aggregate by serve's binding
      layout, live in another partition, or shown at another partition's
      put;
    - on a filesystem that folds case or Unicode spellings, a touched key
      spelled like another key the state knows;
    - a key whose path another decided key's file or directory claims;
    - a file of the partition at or past the lowest dropped position that
      the note does not name;
    - a base load part way, an unfinished full rebuild, a state reset in the
      same section, a copy head other than the kept one, or a read model
      that has not applied the partition to it;
    - a compacted base whose row for a key is another partition's, or whose
      file row and record disagree;
    - a kept file that cannot be put back.
  - A note from an older swamp keeps no scope, and its repair rebuilds in
    full.
- **Refused.** Another log id, a head below the commit's seq, or another
  `txnId` at that seq that the repair did not resolve, fails the command with
  `serve_upstream_diverged`.
  - It is a user error, not exit 75.
  - The message names the address and the copy's directory, and says to
    start a fresh copy by moving the directory aside, so commits not yet sent
    stay in the moved copy's outbox. The fresh copy has a new copy id, so
    the checkout's projection is rebuilt from it before anything is read.
  - The copy is never re-synced on its own: one that holds commits serve
    lost may be what a restore needs.
  - A commit that met the refusal after a stale seq never landed, so its
    unit fails with the refusal rather than as a commit that may land.
  - A commit serve accepted, whose catch-up then finds the divergence, has
    landed, so the command succeeds and warns, and the next command is
    refused.
- **Not checked by the anchor and head checks.** Within one log, some cases
  cannot be told from a rollback, so they are not refused. Another log is
  still refused by its id.
  - a commit serve now withholds from the caller;
  - a partition the caller may no longer read (404);
  - an anchor serve has compacted (410), where the next page applied records
    another anchor;
  - a head whose `txnId` the copy has compacted, where only the seq is
    compared;
  - a copy whose feed has never carried a commit, which has no anchor and
    nothing to mix.

  A 410 at exactly the copy's head on a partition catch-up reads on from the
  head without the check, so the check adds no 410 to the write path.
- **Not checked at all.** Lock requests (`serve_lock.ts`) use a client of
  their own, so their replies are not checked. A lock taken on another serve
  changes no data, and the command's first catch-up or write is refused.
  Restoring a log from a backup taken before its schema-9 migration mints a
  new id, so that restore is refused as another log.

**Serve's replies are untrusted.** The address can come from a committed
`.swamp.yaml` `serverAddress` that the person running the command never
chose, so swamp-club#4062 treats what serve answers as input to check, not as
the copy's truth.

- **Namespace.** A feed page holding a commit outside the copy's namespace
  (the v3 datastore's, empty for a solo one) is refused whole, before any of
  it is applied and before the cursor moves. A partition read already refused
  a commit of another namespace or partition, with the same error.
- **Size.** Every reply is read under a byte limit, counted as the body
  arrives and never taken from `Content-Length`. Past it the body is
  cancelled and the read fails with `reply_too_large`.

  | Reply                         | Limit                                            |
  | ----------------------------- | ------------------------------------------------ |
  | Chunk                         | `CHUNK_BYTES` (16 MiB), or the range for a 206   |
  | Error body                    | 64 KiB, then the status alone maps               |
  | Other small JSON (has, locks) | 1 MiB                                            |
  | Page of more than one commit  | 64 MiB                                           |
  | Page of one commit            | `MAX_WRITTEN_COMMIT_REPLY_BYTES` (about 350 MiB) |
  | Page of the compacted base    | 64 MiB, asked again at half the entries          |

  No byte limit both bounds memory and fits every real page of 1000
  commits, so a page too large is asked again at half the limit, logged at
  debug, down to one commit: at most ten retries from 1000. The smaller
  limit carries over to the rest of that read. The one-commit limit is the
  largest commit serve writes: its own runs commit through the commit-log
  unit of work, which splits only at `MAX_COMMIT_OPS`, so that commit is
  larger than any a client can post (an envelope of at most 4 MiB). It is
  computed from the most inline content, the longest key and the longest
  intent strings. Blob part lists, data-version tag values and
  control-character keys have no length limit, so a pathological commit can
  still pass it and is refused rather than read. A byte bound in serve's
  unit of work would close that.

  The limit bounds bytes, not memory. A reply is held whole before it is
  parsed: the pieces as they arrive, then one copy joining them, then the
  decoded text, then the parsed value, with two of these alive at each step.
  A hostile serve can therefore hold a client at roughly 0.7 to 1 GiB for one
  one-commit page, and more when the body parses into many small values,
  since a parsed value takes more memory than its text. The limit counts bytes
  after `fetch` decompresses them, so a small compressed body can still reach
  it.

**Run index.** The read model's catch-up rewrites run records directly, and
the run index trusted itself while its count matched. So a run another
writer changed kept its old status in `workflow run search`, on serve after a
forwarded commit and in any catching-up checkout. The read model now reports
the record keys each page rewrote or removed (`recordsChanged`), and the
checkout drops those runs' index entries (`dropRunIndexEntries`), which the
next read repairs.

**Chunks.** `CachedServeStorage` is the cache, a `FileSystemStorage`, with
`ServeChunkStorage` (serve's chunk endpoints as `storage/1`) behind it.

- Puts land in the cache with its staging and barrier.
- `get` and `has` fall back to serve, and a chunk read from serve is kept.
  `GET chunks/{sha256}` is hash-checked.
- `list` and `delete` are the cache's, so the local sweep keeps the cache
  bounded.

`ServeChunkStorage` passes `storage_conformance.ts`
(`integration/serve_datastore_storage_conformance_test.ts`) with these
declared unsupported, each with its reason:

- `list` and `delete`: serve has no route for them, and chunk collection is
  serve's;
- other namespaces: one API is bound to its datastore's namespace.

It also differs from a bucket's storage in four ways, which the checkout path
never relies on:

- an uncommitted chunk is visible only to the principal that uploaded it;
- it is visible only while its upload-ledger entry lasts;
- puts count against the caller's upload quota;
- a put with no partition needs `admin`.

**Errors.** Each reply maps to the error the solo path gives the same failure
(`serve_upstream_errors.ts`):

| Serve's reply | The CLI's error | Exit |
|---|---|---|
| Unreachable when the command starts, copy has finished its first read | offline mode ("Working offline" below): allowed work is queued and the command succeeds | 0 |
| Unreachable when the command starts, the work needs a lease the checkout does not hold | `datastore_v3_offline_lease_required`, nothing ran | 75 |
| Unreachable when the command starts, a definition edit | `datastore_v3_offline_config_edit`, naming the definition by kind and name, nothing changed | 75 |
| Unreachable when the command starts, or slow to answer, and a copy that never finished its first read | `datastore_v3_serve_unreachable` (`ServeNeverReadError`): a part of the datastore would pass for all of it, so nothing is read or changed. The message says whether serve did not answer in time or could not be reached; the next command reads on from the last page applied | 75 |
| Unreachable mid-command, request never sent | `datastore_v3_serve_unreachable`, outbox entry discarded, nothing changed (the offline rules never judged this command's work) | 75, or 1 when an earlier commit of the command landed |
| Unreachable after the request may have reached serve | outbox entry kept; the next recovery settles or re-sends it | 1 (may land) |
| `401` | the `swamp auth server-login --server …` hint | 1 |
| `409 stale_seq` | caught up and retried | — |
| `409 precondition_failed` | `config_edit_conflict` for a managed-config definition or the lockfile (swamp-club#4097); otherwise serve's "changed by … at …" message, as a local expect-failed | 1 |
| `409 datastore_v3_writer_fenced` | the same code | 1 |
| `409 commit_lease-lost` | `datastore_v3_commit_lease_lost`, no stack trace, with a hint for the command (resume or recover a workflow run; rerun, or check the behavior's data, for a method run) | 75 if nothing of the command landed, else 1 |
| `409` refusing a commit as it stands (`version-live`, `version-reused`, `expect-failed`, …) | `datastore_v3_partitions_refused`, with `refusals` naming each partition, its reason and its message; the run records that name refused data are held back | 1 |
| Lease lapsed (not renewed in time, force-released, or expired at serve) | `datastore_v3_lease_lapsed`: the work under it is cancelled and the run reports the lapse | 75 if nothing of the command landed, else 1 |
| `503` storage unreachable, writer busy, replication | the same code (serve now answers storage-unreachable and writer-busy as 503, not 500) | 75 |
| `403` | serve's message and the op's index | 1 |
| `410 commits_compacted` | serve's compacted base is loaded; a serve with no base route keeps the refusal | 1 (old serve) |

**What landed decides exit 75.** Exit 75 promises a blind retry is safe, so
a lost lease, a lapsed lease, a fenced writer and an unreachable commit exit
75 only when nothing of the command landed. The record is per command (one
CLI process): a commit to any partition but a run's counts, as does one that
may have reached serve; run records do not, since a rerun makes a new run
(`command_landed.ts`).

**A commit refused as not the leader before serve took it never landed**
(swamp-club#4677). A `503 serve_not_leader` without `inFlight` (a follower with
no leader to forward to, or a leader whose fence check refused the append)
means nothing landed, so the sink counts the commit never sent, as it does
`ServeUnreachableError` with `sent: "never"`: the check of whether it landed
answers at once without reading serve, which during a failover may not
answer, and the unit discards its outbox entry instead of leaving it for a
later recovery. A refusal with `inFlight` (a follower that forwarded before
losing the leader) may have run and is looked for at serve as before.

**A run with no explicit lease stops when serve is gone.** It stops at its
next commit, or when its model lease lapses locally, whichever comes first;
the renewal interval and the per-renewal deadline (one attempt, ending before
the next tick, on the lease's own HTTP connection) are unchanged, so one
stalled renewal never ends a run. Once a commit or a lease left unrenewed
shows serve unreachable, the rest of the command fails at once instead of
waiting out a request timeout per call, requests in flight included
(`latchServeUnreachable`; a read never sets it). A commit refused a connection
shows that only once its wait below has ended. The teardown is then
bounded and releases the writer straight away, leaving kept entries for the
next command.

**A save refused a connection is sent again for a short time**
(swamp-club#6230). A single serve that restarts refuses connections for a few
seconds, and a method that ended meanwhile has done its work. A connection
never made (`ServeUnreachableError` with `sent: "never"`) changed nothing at
serve, so the commit goes again each second under the same txnId, until
`SERVE_UNREACHABLE_RIDE_OUT_MS` (15 s) after the first refusal in a row or
500 ms before the first lease the command holds lapses, whichever is first; the
60 s takeover ride-out bounds the whole send. Then it fails as unreachable
(exit 75), with no outbox entry left. A commit that may have reached serve
(`sent: "maybe"`) is never sent again in that command. The wait needs serve to
have answered the command before, so one that starts with serve down fails or
goes offline at once. The latch aborts requests still connecting, which then
count as maybe sent, so a send that gives up first waits up to 1 s for the other
re-sends in flight to be refused too. A proxy that answers for a serve that is
down (a 502) is an answer, not a refused connection, and is not waited out.

**A lock request that got no reply is cancelled** (swamp-club#4559). Every
`POST locks` names a fresh `requestId`. A request that may have reached serve
but brought no reply (`ServeUnreachableError` with `sent: "maybe"`) is
cancelled at once, best effort with a 5 s deadline, by `DELETE
locks/requests/{requestId}`. Otherwise a lease serve granted as the caller gave
up, or later from a request still queued at a stopped node, holds the lock
until its TTL and the caller's next command waits for it. Serve remembers each
request id, the lease granted for it or that it was cancelled, for
`LOCK_REQUEST_MEMORY_MS` (2 min), at most `MAX_REMEMBERED_LOCK_REQUESTS`
(10,000) of them and `MAX_REMEMBERED_LOCK_REQUESTS_PER_PRINCIPAL` (1,000) a
principal, so one caller's requests push out only its own; they are keyed by
principal, so no caller can cancel another's. The record lives on the node
that saw it; a lease handed over takes its request id along, and until such
leases are settled the next leader answers a cancel `503 serve_not_leader`. An
older serve answers the cancel 404.

**A lock request lost in a takeover is asked for again once its cancel is
confirmed** (swamp-club#5236). The same applies to a `serve_not_leader` reply
with `inFlight`. The cancel is confirmed only by a 2xx reply naming
`cancelled: true`, which only a leader whose lease is confirmed sends: it has
released any lease granted for the id and refuses the id from then on. A
cancel refused as not the leader, even in flight, is sent again, since
cancelling is idempotent. A confirmed cancel is followed by a new `POST locks`
under a new `requestId`, all within the 60 s takeover ride-out from the first
loss and with the same backoff. An unconfirmed cancel (404, a timeout, a lost
connection, the unreachable latch) fails as before, with the first error, and
nothing is sent again. A request naming `holdMs` is never asked for again:
its lease is kept, so a new leader could adopt it without its id. The
local lease deadline runs from the send of the request serve granted, not
from the first ask, since serve's TTL starts no earlier.

A command grant made elsewhere stays unusable. A `POST locks` lease without
`holdMs` is handed over only by a leader that stops with its lead confirmed, so
no new leader adopts one granted while the lead was not. A leader checks its lease
again before answering a grant or a renewal. A command grant made while its
lead went unconfirmed (a process stopped past its lease, perhaps taken over) is
released and answered as `serve_not_leader`, so no caller learns it. A grant
naming `holdMs` is answered 201 as before: its record is kept, and a next
leader may already have adopted it, so undoing it here would leave the key held
by a lease no caller knows, for up to its hold; its holder renews it at the next
leader. A renewal made while the lead went unconfirmed is answered as
`serve_not_leader` too, and keeps the lease for a leader that regains its lead.

**A node that stops answering fails a request in seconds** (swamp-club#4559).
Behind a load balancer whose health check only opens a TCP connection, a
stopped serve process (SIGSTOP, a hung VM) stays in rotation: its kernel
completes the handshake and nothing answers. Each request therefore has a
response deadline besides its whole timeout, within which serve must start
its reply; reading the body keeps the whole timeout. It is the base, plus the
wait the request asks of serve (a lock's long-poll `waitMs`), plus the upload
allowance, never past the whole timeout. The base depends on what serve does
before it answers:

- a read, a chunk check, a lock acquire, renewal or release:
  `SERVE_RESPONSE_BASE_MS` (10 s, never more than `SWAMP_SERVE_TIMEOUT_MS`). The
  setting cannot raise it, so a stopped node is always found in seconds; the
  feed, the base and a bounded partition page limit the work serve does before
  its reply starts instead;
- anything else, a commit or batch above all, which waits for serve to confirm
  the write replicated: `SERVE_COMMIT_RESPONSE_BASE_MS`, serve's own request
  confirm deadline (`SERVE_REQUEST_SYNC_DEADLINE_MS`, 10 s) plus 5 s.

A request that times out either way leaves its connection: the client stops
using its HTTP client (closing it with the client, so requests in flight on it
finish there) and the next request opens a fresh connection the address may
route to another node; a client on the process-wide pool moves to a
connection of its own. The model-lease client shares this, so a renewal that
met a stopped node renews over a new connection next tick. A read or chunk
check that met the response deadline is sent once more on the fresh
connection; nothing else is, and fails as `ServeUnreachableError` with
`sent: "maybe"` as before. A run under an explicit lease stops the same way; the next
command works offline under the lease and queues. Offline mode still begins
only at a command's start.

A reachable serve with no leader counts as unreachable for a command holding a
live explicit lease (swamp-club#4679): a renewal of that lease at bind time or
at the lock that serve refuses as not the leader, in flight or not, or that
outlasts its 3 s reply deadline (`EXPLICIT_LEASE_RENEWAL_RESPONSE_MS`), puts
the checkout offline once, with no second request, while the lease is live by
serve's clock less the skew. A renewal that may have landed is harmless, unlike
a commit, whose deadline is unchanged: a commit already in flight at a leader's
loss ends within that deadline (about 16 s), and an offline-allowed write that
starts after it queues within 15 s, the two-part bar the dogfood gate measures.
A write queued offline is acknowledged locally (exit 0) and becomes visible
through serve, to this checkout and every other, when the next writing command
in this checkout flushes the outbox; until then only this checkout sees it, and
with no later writing command it stays queued.

A read that cannot reach serve uses the copy as it is and warns that it may be
out of date; in json mode it says so as a `datastore_offline` notice on
stderr, as a writing command does. A write never falls back to storage. An entry that may have
reached serve keeps its outbox entry even when its unit fails
(swamp-club#4195); it was discarded before.

**Recovery.** `recoverV3Outbox` lands a serve-mode checkout's entries through
the sink's forwarding store (`forwarded`). An entry whose txnId has landed at
serve is settled once the partition is read. One whose base moved, or that
serve answers with a moved head, is dropped as `head-moved`, as a local one
is: building it again on the newer head let a put or tombstone with no
`expect` overwrite another writer's newer record (swamp-club#4121). An entry
records the fenced lease it was built under (the outbox's `lease_id` and
`lease_fence`, schema 5) and is resent naming it. Once that lease has ended,
usually with the process that held it, the entry is sent again under no
lease: its head has not moved, so nothing was written since, and the head
check is then its only guard (a later lease that committed nothing to the
partition does not stop it). Serve refuses
that only while another holder's lease covers the partition; the entry is
then left for a later recovery (marked left, so the floor never drops it),
with its unit's run entries, so a run record never lands without its data
commit. A lease serve reports as superseded (`stale-lease`) drops the entry
as `lease-superseded`. Entries queued offline follow their own rules
("Working offline" below).

**Working offline** (swamp-club#4195). A serve-mode checkout keeps working
while serve is unreachable, within these rules (`offline_write_policy.ts`,
`serve_offline.ts`).

- **Entered at a command's start only.** The writer hold's catch-up is the
  one place offline mode begins, and only on `ServeUnreachableError` with a
  copy that has read the feed (a never-read copy still refuses with exit
  75). The command warns once that it works from the copy, naming the last
  contact with serve. Offline mode is sticky: it lasts the whole command,
  its commits queue even if serve comes back, and the next command sends
  them. A command that started online and then loses serve fails as before
  (exit 75): the rules never judged its work.
- **Reads and read-kind methods** (`read`, `list`) run from the copy. What
  they record (run records, outputs, data versions) is queued: none of it
  conflicts, or it is rebased.
- **A method or workflow step that changes things** runs only on a
  behavior whose explicit lease the checkout recorded
  (`model_leases.json`), taken while online, and only while that lease has
  not ended by serve's clock: its `expiresAt` must be later than serve's
  now (the local clock plus the last measured offset) plus
  `WRITER_LEASE_CLOCK_SKEW_MS`. Without one it is refused before it starts
  with `datastore_v3_offline_lease_required` (exit 75), naming `swamp
  behavior lease acquire <name> --for <duration>`. Methods with no declared
  kind count as changing things. `model method run` and each workflow step
  are judged before they start; `integration/offline_entry_points_rules_test.ts`
  classifies every command that takes the writer hold.
- **Definition edits** are refused with `datastore_v3_offline_config_edit`
  (exit 75): whether an edit is stale is serve's to decide (swamp-club#4097).
- **The lock offline.** A behavior's lock is the checkout's local lock. A
  recorded explicit lease is adopted with it, never renewed or caught up,
  and still registered, so queued commits record it; the run is cancelled
  if the lease's end (corrected for the offset and skew) passes. A
  read-kind run takes the local lock only.
- **The backstop.** The serve sink judges each queued commit by its
  partition (`checkOfflineCommit`): run and auto-definition partitions
  queue; config and the lockfile never do; a behavior's partition needs a
  live lease or a read-kind run the command entry registered.
- **Queued, not sent.** An allowed commit goes to the outbox marked
  `offline` and the command succeeds (exit 0), warning once that the work
  is saved in this checkout and will be sent by the next command that
  writes once serve is reachable: only a command that takes the writer hold
  flushes the outbox, a read-only one never does. Version numbers count queued entries, so two offline
  commands, or two commits to one partition in one unit, never share a
  version or seq (an indexed `outbox_versions` table, not every entry's
  body). Chunk reads use the local cache only. A later command, offline or
  online, reads what an earlier one queued: the data repository writes the
  version's files and catalog row before the commit is queued, and a
  catch-up that does not hold the queued commit leaves them in place. The
  existing config a managed-config checkout has not adopted waits for the
  next writing command that reaches serve.
- **Leases while offline.** A command does not renew the checkout's
  explicit leases with serve unreachable: it says so once, and each holds
  until its recorded end.
- **Serve's clock.** Every reply's `Date` header measures serve's clock
  against the local one (half the round trip plus a second of uncertainty);
  the last contact and offset are saved in the serve-mode state once per
  command. Each serve-mode commit carries `executedAt` and `clockOffsetMs`
  in the outbox. The commit envelope is unchanged, so no client puts a time
  on a commit serve stores, and an older serve takes the commit as before.

**Outbox states** (schema 6, `state` and `reason`). An entry with no state
is pending, as before. `offline`: queued while serve was unreachable. No
drop rule takes it (`stale-fence`, `overtaken`, `abandoned`, `expired`,
`head-moved`, `unit-dropped` and the 7-day retry bound all skip it): it may
be the only record of a change a run made to real infrastructure.
`rejected`: the flush could not land it; kept and reported with its reason.
Every recovery first returns to `offline` a `rejected` entry that serve
refused because its data version was already live or reused (by its stored
code, or by that message for an entry an older swamp rejected), so it is
renumbered and sent again; only a genuine conflict stays `rejected`.
`quarantined`: serve refused it for a grant the caller lacks; kept for an
admin. An entry the sink is about to queue is prepared already marked
`offline`, so a process that dies before the queue's own mark never leaves
it pending. An entry its unit gave up (`abandoned_at`) is dropped as
abandoned whatever its state: it was never acknowledged, its caller was
told it failed, so it is never flushed later. The schema-6 backfill skips
a body that is not valid JSON, so one damaged entry leaves the migration
standing and is listed unreadable. An unreadable row with a state is kept, never discarded; an
unreadable pending one is dropped, as before. An older swamp refuses a
schema-6 outbox (`datastore_v3_outbox_schema_newer`).

Only pending and `offline` entries hold a copy's reset (a token, address,
namespace or access change, `ServeCopyHoldsUnlandedCommitsError`): they can
still land. `rejected` and `quarantined` entries never land again, so they
do not hold it; the reset empties the outbox in place around them
(`resetKeepingKept`: the fence chain and the sweep start over), never
removing the file while it keeps any.

**The flush** (`offline_flush.ts`). It runs inside the outbox recovery, so
only under the writer hold: read-only commands never flush. Once serve is
reachable, entries go in outbox order, each built under its original txnId,
so a flush cut off part-way settles what landed and never lands an entry
twice.

- **In blocks, as if one at a time.** A run of up to `FLUSH_BLOCK_ENTRIES`
  (16) entries of one partition and lease, none sent before, is built
  together and sent as one `POST commits` when serve takes batches: the
  partition's state and history are read once, and each entry is rebased as
  it would be once the ones before it landed, on that state with the earlier
  entries applied and their commits in its history, their carry merged and
  their txnIds counted as the flush's own. Landed entries settle in order. A
  request that may have run marks every entry it carried sent without an
  answer and stops the flush; an entry serve refused, or whose rebuild failed,
  goes alone with every retry below, and the ones after it start a new block.

- **Rebased, always.** Every entry that records a data version goes
  through `rebaseOfflineCommits` (`offline_rebase.ts`), even when its base
  did not move: each version it writes anew is renumbered onto the end of
  its name (the lowest just above the high-water mark, unless already
  above it), rewritten everywhere it appears (record keys, intents,
  metadata and `metadata.yaml`, the latest marker), and its metadata
  `createdAt` becomes the corrected time it ran. Nothing committed is
  renumbered. A renumbered version never lands on a number another entry
  of the partition still holds queued, so a queued number never names two
  versions (without another writer meanwhile nothing moves; after one, the
  skipped numbers stay empty). Runs, outputs and auto-definitions pass
  through.
- **Later entries follow earlier ones.** Each entry is built on the ones
  before it, so each landed entry hands what it renumbered, the metadata digests it
  rewrote and the corrected `createdAt` of its versions (the rebase's
  `OfflineRebaseCarry`) to the partition's later entries: a removal or an
  append of a version an earlier offline entry wrote names that version as
  it landed, and an append's `expect` follows the rewritten metadata. The
  carry is recorded with the landed entry (`outbox_landed_offline.carry`),
  so a flush cut off between two entries still remaps the second in a
  later command; it is kept while the partition has an entry queued
  offline, past the txnId retention. An entry a cut-off flush landed but
  never recorded is recorded by the next recovery, its carry read by
  pairing its queued commit with the one serve holds under its txnId.
  Without this a removal of a version the checkout renumbered would delete
  another writer's version that took its queued number.
- **Latest** ("Latest after a rebase" in `design/primitives/data.md`,
  `latest_choice.ts`). An offline write becomes latest only when it was
  observed more than 5 minutes (`LATEST_WINDOW_MS`) after the current
  latest. It is judged only against versions the offline writer could not
  have seen: ones that landed after its entry's base and are not this
  checkout's own offline work, landed by this flush or an earlier one
  (`outbox_landed_offline`, kept for the txnId retention). A restatement
  is never the checkout's own, even inside its own commit: it stands for
  another writer's version and competes with that version's observation
  time, so every later entry of the flush is judged against it too. Each
  entry that leaves latest in place restates it, so latest is right after
  every commit of the flush, including one cut off part-way; deferring one
  restatement to the last entry would leave the wrong latest readable in
  between. A write's observation time is its `executedAt` corrected by the
  recorded offset; a committed version's is the earlier of its
  serve-stamped commit time and its `createdAt` (once compaction removed
  the commit, `createdAt` alone, the writer's clock), followed through any
  restatement to its source. Otherwise the current latest stays: the commit
  restates it as a new highest version (a put of the same chunk, its
  metadata with the new version and the reserved tag `_swamp.restates`
  naming the version whose content it holds, the data-version op and the
  latest marker), so the highest live version is latest for every reader.
  A latest that was renamed or has a lifecycle state is not restated. One
  whose content serve will not let the flusher name (`403
  chunk_not_provided` on a commit that restates it) is sent again without
  the restatement: the rebased version then becomes latest and the report
  says so. Keep-last-N collection does not count restatements.
- **Under its lease** while serve still holds it. One that lapsed, was
  released or force-released, or was superseded is sent under the lease the
  checkout holds now on the partition (its explicit lease or the command's
  own), then under none, rebased: never applied over what landed meanwhile.
  Serve refuses an unleased commit while any lease covers the partition,
  the checkout's own newer lease included, so without that step an entry
  whose lease ended before the flush waited for ever behind the newer one
  (swamp-club#5313). A lease serve refused is never named again. Refused
  under all of them, another holder's lease covers the behavior now: it
  stays `offline` for the first flush after that lease is released.
- **The checkout's own queued versions follow the landing.** A queued unit
  leaves its files as if it had landed, at the numbers it queued. When an entry
  lands renumbered, by this flush or by another copy of the checkout whose
  landing recovery settles, every version it moved (`from` ≠ `to`), or every version a landing serve could
  not show queued, is retired at teardown (`retireQueued`, `retireQueuedVersion`).
  Retiring removes the catalog row and the uncommitted files at the queued
  number and keeps any commit there, such as
  another member's version that took the number. Before this, the queuing
  checkout listed a version no other member had (swamp-club#5321). Each version
  the landing moved is also recorded in the checkout's read-model state
  (`queued_leftovers`, per namespace) until a retire removes it or finds a
  version live at its number. A retire the outbox holds back, because a queued
  entry still holds the number, keeps its row and the writer marker, and the
  teardown sweep of a later writer retires it once the number is free
  (swamp-club#5449). The next command's interrupted-writer recovery is not
  enough on its own: its targeted scan keeps an unowned file written before the
  marker's `since`, which an offline write from an earlier command always is.
  Only its full path, taken while dirty tracking is under 2 s old, removes it.
  The table is created at open outside the migrations, so the schema version
  does not change and an older swamp still opens the state, ignoring the
  table. A reset keeps it; the outbox's `outbox_landed_offline` rows are pruned
  8 days after a later landing, so they cannot carry the candidate alone. The
  sweep waits while the read model is incomplete or a rebuild is unfinished: a
  reset clears the versions it shows, so a member's version at the number
  would read as a leftover. A row whose retire fails three times is given up
  with a warning, and one the sweep cannot place is dropped.
- **Versions earlier builds left at queued numbers are swept once.** Before
  the retire, a landing that renumbered left its files at the queued number,
  a version serve never held, so retention never removes it
  (swamp-club#5370). The first writing command after the upgrade, online and
  with a current copy, queues for the same retire every version its own
  `outbox_landed_offline` carries show moved away (`from` ≠ `to`). Each one is
  kept if an applied version or a queued entry holds the number. Once the
  retire completes, the read model's `queued_leftovers_swept:<namespace>` stops
  it for that namespace; the single key an earlier build kept counts as swept
  for every namespace. Records pruned 8 days after a later landing, carry-less
  rows, or a reset outbox leave nothing to find for versions an earlier build
  left; those stay for a hand cleanup.
- **Version directories whose every file a commit removed are swept once.** A
  member checkout can hold a version directory whose every file the read model
  records as removed by a commit (`present 0` in `materialised_keys`, such as
  serve's retention `data.gc`), though the files are on disk; `data versions`
  reads the directories, so that member lists a version the others do not
  (swamp-club#5370). What left them is not known. The teardown that sweeps
  #4139's leftovers, online with a current copy, walks the namespace's `data/`
  files (`tombstonedVersionDirs`) and queues for the same retire each version
  directory that holds only plain files, each with a row that says removed.
  It never queues a directory holding a subdirectory, a symlink, a file with
  no row (local or uncommitted work, which the retire would take too), a
  present file, or a file a present key of another spelling folds onto (on a
  case- or normalisation-insensitive filesystem it may be that key's file).
  The walk keeps its place in `rebuild_progress` and stops at the teardown's
  budget (2 s), so a large checkout finishes over several commands. Each
  queued directory stays noted as pending until a retire handles it, and one
  a queued write kept is noted beside the walk's place; a walk that sees the
  whole tree with nothing pending or kept sets
  `tombstoned_versions_swept:<namespace>`, and any other starts the next walk
  from the top. A directory three walks keep is given up with a warning. A
  full rebuild clears `rebuild_progress`, which only restarts the walk. A file
  left the same way after the flag stays until the reboot check (which expects
  any `present 0` key still listed unsynced absent) or a rebuild removes it.
  A base load brings no row for a file whose deletion the base has forgotten
  ("v3 history compaction", decision 2), so the walk then takes that file for
  local work and keeps it.
- **A recovery shows the checkout's own queued writes again.** Every read-model
  recovery, targeted or full, ends by re-projecting the outbox's still-queued
  entries (marked offline, not abandoned, not landed) in outbox order: each
  key's queued bytes and the entry's catalog rows (`projectCatalog`, per commit,
  no seq filter), with no applied or ownership row, so a landing catch-up
  replaces them with serve's commit (swamp-club#5331). Without it a dropped
  unit's sweep or a full rebuild hid the member's own write until it landed.
  It never writes over committed data:
  - a key is overlaid only when no commit after the entry's base touched it
    (wrote or removed it) other than this checkout's own landed offline
    writes (`outbox_landed_offline`); any doubt, such as a compacted or
    unreadable partition, counts as touched;
  - a version is hidden, its files and its name's `latest` with it, when an
    applied commit holds its number or another writer's commit changed its
    name's `latest` after the base; it renumbers when it lands;
  - `latest` always names a version whose files are present, and the
    catalog's latest agrees: an entry that fails partway, or is aborted,
    takes back its new files and restores each file it overwrote from a hard
    link taken before the write (`_datastore_v3_overlay_undo`, cleared at
    each overlay's start).
  A recovery rewrites nothing already on disk with the queued bytes (inline
  content compared byte for byte, blob content by sha-256), so an unchanged
  queue costs one read of each queued file and no write or sync.
  This checkout's own **online** writes after the base count as another
  writer's: in a checkout whose queue stayed stuck while its online writes
  landed (r8's `off-rel`), the member sees the committed `latest` and outputs
  after a recovery, with its queued versions still listed. Entries skipped
  for a taken number or chunks the cache lacks are named in one log line.
- **A removal whose target changed** (its version no longer live, or its
  record's digest moved) is `rejected`, with the rest of its commit.
- **A partition serve does not show the member** (`404` on its commits: a
  behavior's definition needs `admin` on it, a vault's config `read` on that
  vault) affects that partition's entries only (swamp-club#6579). A `404` for
  the namespace, or a proxy's own, is no such answer and fails the command. A
  partition not shown is never taken as empty or unchanged:
  - The checkout reads serve's feed, which shows a member commits the
    partition's route withholds, then sends the entry on what its copy holds,
    and only when that copy holds the commit the entry was queued on and every
    one since. The base may be a head serve only named in a stale refusal, and
    the feed withholds a whole commit when any of it may not be read, so
    either can stand for a change the member never saw.
  - Otherwise it is `rejected` (`unreadable-moved`) and kept, as is one serve
    refuses because it holds more. So a member who may run a behavior but not
    read its data keeps offline runs of it until they may: serve does not show
    them even their own commits. Each writing command tries again, and what was
    queued after it in the partition waits (`queued-behind`). A behavior's own
    record only an admin may read, so no grant would let it go: it is refused
    once (`unreadable-definition`).
  - The send is recorded first (`sentMaybeAt`), since no later read could
    show that it landed. A refusal that proves no send of it ran takes the
    record back.
  - Refused as `forbidden`, it is `rejected` (`grant-missing`), not
    `quarantined`: serve keeps no quarantine of a partition its author may not
    read, so no admin could accept it. Each writing command sends it again, so
    it lands once the grant is there. Serve knows a behavior not created yet
    by its id alone, so the reason names the grant on its type; for a restricted type
    it names the admin access serve asks for.
  - A `forbidden` answer to an entry sent before proves nothing about the
    earlier send, as serve judges access before it looks up the txnId, so
    its reason says it may already be in the datastore. Recovery says the
    same of a prepared commit it drops without being able to read back.
- **Nothing recorded under a behavior goes before its create**
  (swamp-club#6580). Serve refuses a create whose name another checkout took
  meanwhile. Entries of a
  behavior whose queued create has not landed wait with it
  (`create-not-landed`), and are `rejected` with it (`create-refused`), the
  unit's run records too, even one that wrote no data: serve would otherwise
  hold data under an id no name leads to. A create `rejected` by an earlier
  flush holds what was queued under it since.
- **Refused for a grant** (`403` with reason `forbidden`) is
  `quarantined`; refused for its content (`content-refused`, a forwarded
  run's outputs) is `rejected`.
- **A version serve holds already** (`version-live` or reused: the copy
  lacked a version that landed, such as this checkout's own may-land commit)
  raises the rebase's floor to that version and sends again, up to the same
  bound as a sequence gap; past it the entry stays `offline`, never
  `rejected`. Queued versions also count the outbox's pending entries, so an
  offline write does not take a version an unconfirmed commit holds.
- **Serve unreachable again** stops the flush; the rest stays `offline`.
- **A txnId serve says landed already** (`409 txn_id_reused`, a copy that
  could not see its own landed commit) is judged on serve's commit under it,
  read from the entry's base to serve's head:
  | serve's read | the entry |
  | --- | --- |
  | the same writes, renumbered | lands; its queued numbers are retired |
  | different writes | `rejected` (`txn_id_reused`), never sent again |
  | serve compacted past the base (`410`), the rest read to the head without it, and the `409`'s landed `seq` at or below the compaction point | lands unverified, with one notice; every number it queued is retired, a commit there kept |
  | not found otherwise (past serve's replicated head, filtered, or a serve whose `409` names no `seq`), failed, timed out, or did not advance | the entry's partition waits (`serve-unconfirmed`); the next command sends it again |
  An abort is rethrown. Only a confirmed difference rejects: the refusal
  itself says the txnId landed. Compaction is bounded by retention, not by
  what serve replicated, so a fold of an unreplicated tail (a clock running
  ahead or a forced `--before`, then a takeover in the same window) is the one
  case an unverified landing could still be wrong.
- **An error of the entry's own** (a chunk missing from the checkout's
  cache, content that does not check, a commit that cannot be rebuilt)
  makes it `rejected`, and the flush goes on. Any other local failure (a
  full disk, a refused permission) stops the flush and the entry stays
  `offline`, tried again by a later command.
- An entry that may have reached serve and is still unsettled past the
  8-day txnId retention (`COMPACTED_TXN_RETENTION_MS`) is judged on the
  partition's log since its base, once caught up: landed, it settles; absent
  while nothing past its base is compacted, it never landed and is sent as
  any queued entry. A copy behind serve's compaction loads serve's base, so
  its own compaction point covers serve's. Only once compaction passed its
  base, so its txnId may be pruned, is it `rejected` (possible duplicate),
  never resent blind.
- Each command reports once what its flush did: versions rebased, which
  version holds each name's latest once the flush ends (`latestAtEnd`),
  entries rejected or quarantined. Each rejected write is named
  (`rejectedWrites`: behavior, data name, version, txnId, reason, whether it
  retries, what to do), with a warning per write on stderr in log mode, and
  `datastore status` lists the same per entry. Each entry left waiting is
  named too (`waitingWrites`: behavior, txnId and why: another holder's
  lease, a version serve keeps refusing, queued behind one of its
  partition's that waits, serve unreachable, an unanswered send, a local
  failure, serve's commit under a reused txnId left unread). A behavior whose head entry serve refused gets one warning
  naming the count, the reason and how they land; the unreachable cases are
  not warned twice, as the command already says it works offline.
- **Releasing a lease** that offline entries were queued under still
  releases it, and `model lease release` warns with their count
  (`queuedOffline` in json): the next writing command in the checkout sends
  them, under a lease it holds then or under none, and they wait if another
  holder takes the lock first.

**Quarantine.** A quarantined entry is deposited with serve, with its
chunks: a revoked principal cannot `PUT chunks`, so serve keeps both in the
control plane under `quarantine/<txnId>`, with the depositing principal and
the reason. A deposit takes one of its caller's upload slots
(`MAX_CONCURRENT_CHUNK_REQUESTS`, shared with commits and chunk uploads;
`429` past them, where a commit would wait) before its body is read, and its txnId is lowercased
before anything reads it, the form every landed commit carries, so a
re-cased copy of a landed change is answered `quarantine_landed`. Its
chunks are decoded only once the checks below keep it
(swamp-club#4258). Serve stamps the caller as the principal and runs
`authorizeCommit` again, taking the deposit only when that refuses it as
`forbidden`, so the route is not a drop box for anything else; it refuses a
txnId that already landed (`quarantine_landed`, 409), whose acceptance would
record another commit's seq against it; and it keeps one only
when the caller may read the commit's partition, as `GET
partitions/{p}/commits` decides (`quarantine_not_readable`, 403,
otherwise): a caller with no stake in a behavior cannot fill the shared
caps with changes refused by construction. Deposits are capped at 32 MiB of
chunks per deposit (`MAX_QUARANTINE_DEPOSIT_BYTES`, far below
`MAX_COMMIT_BODY_BYTES`, since a control-plane put holds the object in
memory), 32 held and 128 MiB held per principal
(`MAX_QUARANTINED_BYTES_PER_PRINCIPAL`), and 1024 held in all; an accepted
or discarded change frees its share. A larger commit stays quarantined in
the checkout only. `swamp
datastore status` lists the checkout's `offline`, `rejected` and
`quarantined` entries; with `--server`, an admin also sees serve's
quarantine. `swamp datastore quarantine accept <txn_id>` (`admin` only)
moves the commit's chunks into chunk storage and applies it through the
normal commit path, rebased, with its content bindings checked again. The
admin's authority answers only for the write grant the author lacked:
everything the commit carries or names (expression, vault and data
references) is judged with the author's access as serve knows it now: the
principal it is stamped as, with the groups serve itself keeps for it,
read from the current policy. The identity-provider groups and collectives
the author's token carried at deposit are kept in the record for the audit
trail only: serve cannot read them again for someone else, so they are
never lent from the past. A change the author may not make that way is
refused (`quarantine_content_refused`, 403, audited) and stays held for an
admin to discard. A chunk the deposit did not carry is the rebase restating
the current latest: the author must be able to read it, as a forwarded
commit's possession is proven, or the accept answers `chunk_not_provided`
and lands the change without the restatement, its version then latest, as
a member's own flush does. The held content goes only once the change
it landed is confirmed replicated: otherwise the accept answers a
retryable `503`, the change stays held, and a leader that loses the lead
meanwhile leaves it for the next one to land. An accept of a change
already landed (that replication, or an accept that stopped before
marking its record) confirms replication and marks the record at the
seq it landed at, never landing it again (swamp-club#4258). It does so
only when the commit at that seq is the author's: one another writer
landed under the txnId, or one compacted since so its author cannot be
read, is refused (`quarantine_refused`) and stays held for an admin to
discard. A non-admin
accept is refused and audited, as a
non-admin discard or forced release is. The commit's principal stays the
original author; the accepting admin is
recorded in the quarantine record (kept, marked accepted) and the serve
audit log, never on the commit: `Commit.fromJSON` refuses unknown fields,
and older checkouts and followers read commits from the feed. The member's
next command settles its entry by txnId and says it was accepted at
serve.

A change that must not land is discarded instead: `swamp datastore
quarantine discard <txn_id>` (`admin` only, audited as
`datastore.quarantine.discard` whether it is allowed or refused). Serve
removes the held content and keeps the record under
`quarantine-discarded/<txnId>`, marked discarded with the admin and when;
only held records count against the caps, so a discard frees room for
other deposits. Discarding twice answers a duplicate; an accepted change
cannot be discarded (`quarantine_accepted`) and a discarded one cannot be
accepted (`quarantine_discarded`). Accept and discard run one at a time
with deposits, so they never both act on one change. The member's next
command asks serve what became of each quarantined entry
(`GET quarantine/<txnId>`, answered only to its author or an admin) and
keeps a discarded one as `rejected` with the reason "discarded at serve by
an admin": kept, never sent again.

**Limits (later items).**

- A base load has no bound on its number of pages, as the feed has none:
  a hostile serve can grow the staging file on disk.
- A grant widened after a copy loaded the base brings back the compacted
  records it now allows only through a reset of the copy (swamp-club#4089,
  "Reset when the caller's read access changes" above): the second command
  after the change, or later within the cooldown.
- A command's lease lives in the leader's memory: a leader that crashes, or a
  restart or takeover longer than the lease, ends it and cancels its run.
  Explicit leases are kept ("Leases kept across a takeover").
- Recovering an explicit lease from a member who never came back is an
  admin's forced release; nothing ends it sooner than its hold of up to
  24 h.
- Team mode requires `managedConfig`. Without it, behavior definitions are
  repository files (`models/`), not datastore records. Serve judges a
  forwarded run's step outputs against its own checkout's definitions, so a
  workflow run on a behavior defined only in the member's checkout is refused
  (`403`, "a step output names data of a behavior that does not exist"). The
  run serve already recorded then stays `running` until serve's next start
  marks it `interrupted`. Serve warns at start on a v3 datastore whose
  `managedConfig` is not `true` (`teamModeManagedConfigWarning`,
  `src/cli/commands/serve.ts`); runs serve starts itself use its own
  definitions and are unaffected. It warns on every such serve, solo ones
  too: no existing signal tells a team's serve from a solo one. A claim is
  optional and serve takes members' forwarded writes unclaimed, every v3
  serve holds a peer key, a single node needs no `--advertise-address`, and
  a forwarded write is seen only after the first member's run. The warning
  says a serve no member writes through can ignore it. With `managedConfig`, definitions,
  workflows, vault configs and lockfile are datastore records every member
  shares and whose edits are refused when stale (`config_edit_conflict`,
  swamp-club#4097).
- Per-file config is `p5-config`. The live feed is `commits.subscribe`
  ("Team mode: forwarding and the commit feed"): `workflow run` and
  `model method run` on a serve-mode checkout watch it while they run, and
  catch up through the changes feed when it brings commits.
- `swamp datastore claim` and `release` follow in "Team mode: claiming a
  datastore".

**Testing.**

- Each adapter has unit tests: the client, the errors, the sink, catch-up,
  the storage and the serve-mode state.
- Property tests cover `appendObserved` and the follower stores, against
  gapped sequences.
- `integration/serve_upstream_test.ts` drives real checkouts against a port-0
  serve with admin and member tokens, compares them with a solo checkout, and
  proves storage and its lease are never touched.
- `integration/serve_upstream_compacted_base_test.ts` loads serve's base into
  a fresh copy and one left behind, with scoped grants, a load cut off
  part-way, a serve moved after a load and a claimed datastore;
  `integration/serve_datastore_base_test.ts` drives `GET base`'s filtering.
- The error rules are each red-checked.
- `integration/serve_v3_offline_flush_test.ts` reaches serve through a
  proxy it takes down and brings back: a write under a lease lands with its
  fence; two offline commands never share a version; work without a lease
  is refused before it starts while reads and read-kind methods run; an
  offline definition edit is refused; read-only commands never flush; the
  three `latest` outcomes with serve's clock shifted; a lease ended while
  offline lands after another member's write, rebased and unleased; a flush
  cut off after a send resumes without duplicates. Property tests
  (`offline_rebase_property_test.ts`) check that a rebase never renumbers a
  committed version, that queued versions never collide, and that two
  members flushing in either order never leave latest more than 5 minutes
  behind the newest observation. `integration/serve_v3_team_mode_test.ts`
  takes over from a leader while a member holds an explicit lease (Workers
  as machines): the lease survives and its renewal succeeds.

### Team mode: lazy model files

A serve-mode checkout's first command loads serve's compacted base. Writing
every model's data and output files then costs the first command minutes on a
large datastore, though a command touches a few partitions. So the base load,
and every page applied after it, writes as before except a model partition's
data content files (`data/<type>/<id>/<name>/<version>/raw`), which it records
as **owed**: logically present, not yet on disk, their chunks not fetched.
`metadata.yaml`, latest markers, outputs, and config, definition and run files
are always written, since their readers do not hydrate. A content file is owed
only when nothing is on disk at its path; one already there is written at
once.

**The contract.** Data content files under `.swamp/` for partitions this
checkout has not touched may be absent until hydrated. Read them through swamp
(`data get`, `data query`, expressions, methods, an extension's async
`getContent`), which hydrates on read, or run `swamp datastore sync --hydrate`
to write every owed file, for tools that read `.swamp/` directly. A printed
`contentPath` may name an owed file not yet on disk, and an extension's
synchronous `getContentSync` and `getContentPath` cannot hydrate, as with a
lazy v2 datastore. Switching a checkout to `hydrationStrategy: full` stops new
owing; files already owed still hydrate on read or on `sync --hydrate`.

**When it applies.** `v3LazyModelFiles` (`lazy_hydration.ts`) decides: a
serve-mode checkout whose `hydrationStrategy` is unset or `lazy`. A
filesystem-mode v3 checkout, a bucket checkout, and `hydrationStrategy: full`
never owe files; `full` is the opt-out for a checkout whose `.swamp/` other
tools read. `v3LocationOf` (`repo_context.ts`) sets `lazyModelFiles` on the
location it binds, from the extension config's `hydrationStrategy` or, for a
filesystem config, the marker's, and `v3DatastoreFor` opens the handle with
it.

**Never stale.** Laziness changes when a file is written, never what a read
sees:

- a page apply that writes or removes a key clears its owed row in the same
  state batch, so an owed row never outlives a newer commit to its key;
- a hydrate writes the file only when the owed row still matches the read
  model's state (owner and mark), through the guarded write, under the read
  model's exclusive section and the writer section or lease a catch-up takes;
  one that cannot take it fails loudly;
- the owed row is cleared only after the file lands, so a crash mid-hydration
  leaves the key owed and the next read hydrates it again.

**Reads.** `v3RepositoryFactoryConfig` gives a lazy checkout's contexts an
owed-only `HydrateFileHook` (`v3OwedFileHook`, marked `owedOnly`) that calls
the handle's `hydrateOwedPath`. The unified data repository consults it only
when a content file is absent; it never refreshes a present or short file as
a v2 lazy hook does, so `isContentAcceptedSync` and the accepted-short rules
are unchanged. A path the hook reports not owed falls through to the
unreadable-content lookup, so an unreadable record still fails loudly and
never reads as absent.

- `data query` and `data get`: the async match reports a row with absent
  content, `ensureContentLocal` hydrates it, and the match runs again, so an
  owed row is never dropped as stale. A row that is neither owed nor present
  stays dropped. The synchronous match (`querySync`, used by
  `data.listVersions`) cannot hydrate, so on a repository whose content may
  be owed (`contentMayBeOwed`) it keeps the row, as a lazy v2 datastore's
  match does.
- Expressions: the resolver's prepare step (`ensureReadSet`,
  `ensureContentLocal` before `data.latest`'s synchronous record build, and
  `materializePath`) goes through the same hook, so a synchronous read of an
  owed file sees its content.
- Locks: a behavior lock and a run claim hydrate their partition's owed files
  before the work under them runs (`hydrateV3BehaviorPartition`,
  `hydrateV3RunPartitions`), from the serve lock's `onAcquired` after its
  catch-up and from `catchUpV3AfterBehaviorLock` and `catchUpV3AfterRunLock`,
  for at most `LOCK_HYDRATE_BUDGET_MS` (2 s, swamp-club#5219). A partition
  owing more than that writes stays owed past the budget, and the work's reads
  hydrate the files they touch, so a lock on a large partition no longer waits
  for every owed file (a returning member's lock took 60 s for about 36k).
- A command's end hydrates nothing: on a writing member each catch-up owes
  other members' files, and writing them all at every teardown costs more CPU
  per write than writing them as they applied. An owed file waits for a read, a
  lock on its partition, or `swamp datastore sync --hydrate`.
- `swamp datastore sync --hydrate` drains every owed file and reports the
  count (`{"mode":"hydrate","filesHydrated":N}` in JSON). On a v2 datastore it
  is refused with `hydrate_not_supported`. `datastore sync` takes serve mode
  (`SERVE_UPSTREAM_COMMANDS`) so `--hydrate` reaches the copy that owes the
  files; without the flag it refuses a format 3 datastore as before, now
  without binding its storage.

### Team mode: joining from a head base

A fresh member's copy (no feed read, no base) asks serve for a **head base**
before its first feed read: serve's base folded through a follower's applied head, sent as one
stream. It installs that base, so it replays no retained tail, and its read
model loads the base with no net plan and no tail. A member that cannot use one
pages serve's base as before.

**The trust model is the paged base's.**

- **Filtering.** Serve filters each entry for the caller who asked, with the
  paged base's own rule (`projectBaseEntry`, shared by both routes). A
  partition's marks come from the fold the entries came from.
- **Parsing.** The member parses every entry with the paged base's parser
  (`observedBaseEntryFromJSON`), stages it in `ObservedBaseStaging`, and
  installs it with `installObservedBase` and `recordBaseLoaded`. Partition heads
  come only from the partition entries it was sent.
- **What a head base carries.** No paths, no read-model rows and no catalog
  rows: the member derives everything itself, as after a paged load.
- **The manifest** names the format, the namespace, the log id, the head and the
  fold generation. It names no partition, so it discloses nothing the caller
  may not read.

**The stream:** `GET head-base`.

- The body is gzipped NDJSON: a manifest, the entries, and a trailer holding the
  rows, bytes and SHA-256 of the uncompressed lines before it.
- It is served as `application/gzip` with no `content-encoding`, so the member
  decompresses it itself.
- **The member's caps.** It counts compressed and decompressed bytes against a
  64× expansion, 4 GiB, a row cap and a 16 MiB line cap, so a bomb is refused
  before it is staged.
- **Checks before install.** The trailer, and the manifest's log id against the
  log id the member recorded.
- **Staging is never resumed.** Its file is removed on any refusal, cut-off or
  crash, and the member then pages from the start.

**Where it is offered.**

- `head-base` is in `x-swamp-datastore-features` on every node of a bucket team
  alike, unless `SWAMP_SERVE_HEAD_BASE=off`. The client's flags are
  last-writer-wins, so a per-node flag would flap.
- A node with no current fold answers 409 `head_base_elsewhere`. That covers the
  leader, a stale follower, and a follower still seeding. The 409 carries
  `retry`: true from a follower, or from a leader with a follower subscribed to
  its commit feed; false otherwise. The generic read-refusal retry ignores 409.
- The member asks once per catch-up:
  - with `retry`, up to five times. Each 409 retires the connection it came on,
    pooled or not, so the next ask is placed afresh: with one follower beside
    the leader, 1 join in 32 reaches only the leader;
  - without it, or on an older serve's 404, it goes straight to the feed. So a
    team with one serve pays one request per fresh join, and never more.
- Filesystem teams have no fed follower copy, so they never offer it.

**The fold** (`HeadBaseDriver`, `HeadBaseFolder`).

- **Where it lives.** Each follower keeps its own fold under its copy's
  directory (`head-base/`).
- **Seeding.** The fold is seeded once from the copy's own base, read in pages
  through the store serve already holds.
- **Feeding.** It is fed the copy's commits at the leader's cursors
  (`appendFromLeader`), up to `min(copy head, commitFeed.bound())`. It is never
  fed past the commits whose policy and resolver effects the follower has
  applied.
- **Which history a fold belongs to.** The log id is not enough: a restore keeps
  it, even one that rolls the copy back and gives it another history. A fold
  records the copy store it was built from, that store's file generation (which
  moves whenever a restore replaces the file) and the `txnId` of the commit at
  its head. A refresh that finds any of them changed, or the head commit gone,
  drops the fold and seeds afresh. An offer, and every streamed page, refuses a
  generation built from a file since replaced or whose head commit the copy no
  longer holds. Any later fold or cache keyed on the copy's history follows the
  same rule.
- **Folding.** At most every 5 min, or every 60 s while 200 commits are pending
  (each fold copies the whole base), it folds through that head with the
  same compaction the leader runs, passing the fold's own writer fence.
- **Publishing.** Each fold is published as an immutable generation file, a copy
  of the closed working store. A stream holds its generation open; a superseded
  generation is removed when its last stream ends.
- **Threading.** The fold runs in-process, as the leader's own compaction does:
  in batches that yield between them. A Worker's module named by URL is not
  in the bundled release binary, so no production Worker is started.
- **Replay.** The fold store opens `replayed: true`, so an append applies as a
  replay does and skips only the version-reuse check. The seed takes each
  partition's marks as the copy stands now, ahead of its base; a version
  recorded after the base and removed since is already "removed" in the seed.
  The leader validated every commit, and after the replay the fold's marks
  equal the copy's. A rule pins `replayed: true` to the fold.
- **Back-off.** A refresh that fails drops the fold, so the next one seeds
  afresh, after 10 s doubling to 10 min. Each distinct failure is said once, at
  info.
- **Fences.** The seed starts with no writer fence, and each replayed commit
  raises it to the commit's own, so commits written before the copy's
  current fence fold as the copy took them.
- **Stopping.** On a lease take the driver is abandoned: nothing more is offered
  or folded, the seed stops between pages and the fold between compaction
  batches, and the take never waits. A file copy in flight cannot be
  interrupted, so it ends in the background; shutdown waits for it. A leader
  never folds or streams.
- **Logs.** A seed's start and end, each publish, each failure, and a skip with
  its reason, all at info, so a follower without a fold says why.
- **Limits.** Four streams per node, one per principal.

**Mixed versions.**

- A new member of an older serve hears no `head-base` feature, so it pages.
- An older member of a newer serve never asks for one.

**Equality.** The reference is the per-caller base the leader would serve after
compacting exactly through the head. A commit the caller can read only in part
is hidden whole by the feed but shown entry by entry by a base, as after the
leader's own compaction.

### Team mode: leader election and followers (datastore rework Phase 5)

Before swamp-club#4096 a v3 serve ran single-instance: a second serve node
waited out the lock timeout and failed with `datastore_v3_writer_busy`, and
serve kept its control plane in its checkout, where no other node could see
it (swamp-club#3962). Now every serve node behind one address shares the
datastore, and the writer lease elects the leader.

**Roles.** The node that holds the datastore's writer lease leads: it writes,
runs work and keeps the leader's timers. The others follow. Serve asks for
its hold with `followV3Lease`: `holdV3Writer` (`follow: true`) tries the
lease once, without the lock timeout, and a busy lease leaves the node
following, its copy made current for reads (`followV3Datastore`), or left
trailing for the commit feed to complete (below). Nothing is recovered, marked
or replicated by a follower.

- `ServeLeadership` (`src/serve/serve_leadership.ts`) tracks the role. On
  every tick (10 s, or just after the holder's lease expires when that is
  sooner) a follower tries the lease once and, when it is busy, restores its
  copy from the published lineage when it is behind, or holds commits past
  the head's acknowledged mark that it wrote as leader and never replicated
  (`refreshV3FollowerCopy`), and reads the leader record. A refresh still
  running when the holder's lease expires runs to its end, and the next tick
  tries the lease (swamp-club#4679, "Phase 4D2" in
  `datastore-litestream.md`), unless it runs 60 s past that lapse, when it
  is taken for hung and aborted. No other wait in a follower's tick outlasts
  the tick, so a leader that stalls with its feed socket open is replaced
  once its lease lapses (swamp-club#5040). A follower whose leader says it is stepping
  down (a `steppingDown` frame on the commit feed, for a subscriber that
  named the `leader-stepping-down` feature) or whose feed the leader's end
  closes is awaiting a new leader (`leaderGoing()`): it tries the lease every
  second until a leader record names a higher fence, for at most 120 s
  (`AWAIT_NEW_LEADER_MS`), so it takes over about a second after a planned
  release rather than up to a tick later. See "Rolling a team" in
  `design/primitives/serve.md`. A follower that wins takes the
  writer's full hold path: restore the latest replicated state, raise the
  fence, check the claim, recover the outbox and start a lineage at its
  fence.
- A leader whose lease another node took over (a higher fence) does not
  follow: it stops (`onLostLead`). Its role changes first, so its gates
  refuse, and serve shuts down as on SIGTERM: it takes no more work, its
  queued webhook runs stay pending for the leader to replay, its timers
  stop, and it exits 75 for its supervisor to start it again as a fresh
  follower. No state of its time as leader (queues, timers, runs, its
  instance id) carries into following. Team mode needs a supervisor that
  restarts serve: the Docker image's restart policy, systemd, launchd or
  Kubernetes.
- A leader that cannot commit steps down (`wireLeaderCommitHealth`,
  `src/serve/leader_commit_health.ts`). Every storage failure on its own
  commit path counts once: an append or read-model catch-up that fails
  (`onV3CommitOutcome`), and a forwarded commit or other datastore API write
  that fails. A storage failure is a full disk, an I/O error or read-only
  storage, read from SQLite's and the OS's error codes in the error or its
  causes, and from no message but two fixed ones: SQLite's own text on an
  `exec()` error, which `node:sqlite` throws without an errcode, and the
  Litestream sidecar's own report of its writes, since a refusal can fill a
  message with a client's record key;
  locks, refusals and the network never count. A landed commit, or
  a catch-up that applied one, starts the run again. Three failures in a row
  spanning at least 10 s trip it, so neither one failure nor a burst of
  commits failing together does. Once a run has begun the leader also writes a
  small probe file beside its copy every second (`probeStorage`); a probe that
  fails counts like a commit, so the trip comes about 10 s after the first
  failure whatever the commit rate, and a probe that succeeds counts for
  nothing, since a small write can land while replication still cannot. A
  datastore API write that fails on the leader's own storage, before or after
  the trip, is refused as `serve_not_leader` rather than an internal error:
  nothing was acknowledged, and the retry reaches the next leader, or finds a
  commit that did land by its txnId. On the trip the leader logs the cause,
  answers `/ready` 503 `cannot_commit`, refuses datastore API writes as
  `serve_not_leader` (naming no leader, so clients retry and reach the next
  one), stops renewing its writer lease (`stopV3WriterRenewal`) and stops as a
  lost lead does, exiting 75 and releasing the lease at exit. Followers, told
  it is stepping down, try the lease every second, so one leads within about
  25 to 35 s of the trip whatever the shutdown drain: the unrenewed lease
  lapses at its TTL plus the skew allowance, and the fence at the append
  refuses anything the draining node commits after that. The restarted node
  follows once it boots. Two limits are accepted: a node whose storage is
  still full can win a released lease back before the standby takes it and
  trip again, and a team of one restarts on every trip instead of staying up
  for reads.
- The lease and its fence alone decide who commits. The leader record
  (`leader/current` in the control plane: instance, fence, node address,
  since) only names the leader to followers, so a stale record can name the
  wrong node but never lets a follower write. The node address is the
  listener's (`scheme://host:port`); a wildcard or loopback bind address
  names nothing another host can reach, so the record leaves it out unless
  the node advertises one (`--advertise-address`, swamp-club#4120), which
  the record names instead. Serve refuses to start when the advertised
address is plain http to a host that is not loopback, since the peer key and
forwarded credentials would cross the network unencrypted, and a node joining
a team refuses when the leader record names such an address (an older or
opted-out leader). `--allow-cleartext-advertise` (serve.yaml
`allow-cleartext-advertise`) accepts the risk, leaving a start-up warning. The
listener's own address is never plain http off loopback: an off-loopback bind
already requires TLS. A leader record that cannot be read at start-up is not
judged, and a later leader is not re-checked at runtime.
- A node takes the lead in order: it records itself, does the leader's work
  (below), and only then changes its role, which opens its request gates, so
  what it settles and sweeps on taking the lead is never work it has just
  accepted. A node whose record cannot be written does not lead yet: the
  next tick retries the record, not the lease. A node that took the lease at
  boot writes its record before it listens or settles anything. A node that
  boots following has its gates closed from the first request, before its
  leadership exists.

**What a follower refuses.** Since swamp-club#4120 a follower forwards
each of these to the leader ("Team mode: forwarding and the commit feed")
and refuses only when no leader can be reached. Writes it cannot forward
are refused with `serve_not_leader` (`ServeNotLeaderError`, exit 75:
nothing was taken, so a retry is safe), in one place per surface:

- WebSocket requests: `followerRefusal` (`src/serve/follower_requests.ts`)
  before the handler runs, so no step's side effect happens first. Every
  dispatched request is either in `FOLLOWER_REFUSED_REQUESTS` or
  `FOLLOWER_READ_REQUESTS` (`integration/serve_follower_requests_rules_test.ts`);
  an unknown request is refused. The error frame names the leader.
- The datastore API: every write after authentication, as a 503 with
  `Retry-After` and the leader. A chunk check (`has`) is a read. The CLI's
  serve upstream maps it to `ServeNotLeaderError`. It never retries a write;
  that refusal goes through the outbox and offline paths. A read (any `GET`,
  and `has`) refused as `serve_not_leader` without `inFlight`, or as
  `serve_follower_behind`, is retried with backoff (250 ms doubling to 2 s,
  capped by `Retry-After`) within a 15 s budget
  (`SERVE_READ_REFUSAL_BUDGET_MS`), shared by every client of that serve in
  the process and reset by any reply that is not a 503 or by the command's end
  (swamp-club#4579). A refusal naming a leader on the configured host, over
  https or on loopback, is followed for the rest of that read; its reply is
  read only when it names the datastore log the configured serve named, and a
  leader that does not connect, names another log or fails sends the read back
  to the configured serve. Past the budget the refusal is thrown as serve sent
  it: a stale follower's names the refused read (`reads: true` in its body).
  `datastore status`'s probe and the lock listings opt out and answer at once.
  A partition read from a caller whose copy holds more of the partition than
  this follower's is refused as behind
  (`serve_follower_behind`, see "Team mode: the CLI's serve upstream"), after
  authentication and the read check (swamp-club#4254).
- Readiness: a node that starts as a follower with a leader feed reports
  `/ready` only once its copy holds the head the leader names and the
  follower's commit effects (policy snapshot, config) are applied through
  what its read model held at that moment, so commits still landing cannot
  hold it back (`awaitFirstFollowerCatchUp`, `src/serve/follower_ready.ts`;
  `effectsReachNow`, `src/serve/follower_policy_wiring.ts`). A token check reads
  the token record from that copy, so a node ready before it would refuse
  tokens the other node accepts. The wait has no timeout: past 30 seconds it
  logs where the copy stands, then again every minute, and stays 503; it stops
  at once if the node takes the lead or shuts down. A node restored from the
  bucket after a takeover can trail the members' copies, and the team address
  would otherwise route them to it (swamp-club#4254, swamp-club#4432). A
  refused token is logged with its reason and the node's uptime, readiness,
  role and catch-up state (the cursor applied, and the leader head named at the
  last check, which can trail it), and a token name locked out after five
  failures in a row is logged when the lock starts. After that, a team
  follower answers `/ready` 503 `feed_silent` when its leader's commit feed
  has sent no frame for 12 s (`FollowerFeed.silenceReason`, counted from each
  frame's arrival and not reset by following the same leader again after a
  restore) and the holder's lease, as its last tick read it, is past its lapse
  plus 1 s, unless it is taking or holding the lease; a team leader whose lease
  the store has not confirmed within its TTL answers 503 `lead_unconfirmed`
  (`ServeLeadership.unreadyStatus`). Some node therefore answers `/ready`
  while a frozen leader is replaced, as "Load balancer health checks on a team"
  in `design/primitives/serve.md` describes (swamp-club#5231).
- Webhooks: a verified delivery gets a 503 with `Retry-After`, naming no
  leader. Cron fires are left to the leader (the fire dedup answers
  "claimed by another instance"), as they are by a leader whose lease was
  taken over before its next tick.
- Workers: enrollment is refused with `serve_not_leader` before the token
  is redeemed. Workers retry any code outside
  `PERMANENT_ENROLLMENT_ERROR_CODES`, so they reach the leader.
- The HTTP signal and cancel routes: after authentication, as the
  datastore API (`followerHttpRefusal`).
- Commits: `refuseV3FollowerWrite` in the handle's `assertWriterCurrent`,
  the choke point local units and forwarded commits share, is the backstop
  for a node that holds no lease. A node whose lease was taken over is
  refused as fenced (`datastore_v3_writer_fenced`, exit 1) instead: a commit
  that reaches it ran its request's work first, so a blind retry is not
  safe, and "nothing was changed" would not be true.

A follower answers reads from its own copy only while it is fresh: one that
went three ticks (30 s) without a refresh refuses reads with the same code,
so a revoked grant stops allowing reads on a follower within that bound.

A leader answers only while its lease is confirmed (swamp-club#4559). A
process stopped past the lease's TTL (SIGSTOP) may have been taken over by
the time it runs again, and until its next renewal it would still answer
from a copy behind the new leader's, as the leader. So a leader whose last
successful writer-lease renewal is older than its TTL (15 s for serve's
hold; another node judges the lease expired no sooner than that TTL plus the
clock-skew allowance) refuses every datastore API request
as the retryable `serve_not_leader`, never sent and naming no leader, and asks
for a renewal at once (`v3WriterLeaseConfirmed`, through the follower gate's
`leadUnconfirmed`). A renewal that confirms the lease lifts the refusal; one
that finds a higher fence loses the lead as before. The check reads a
monotonic clock, so a step of the wall clock never trips it. That clock stops
while a VM is suspended, so a suspend is not caught: a VM resumed past the
TTL answers as the leader until its next renewal, at most a third of the TTL.

This refusal, and the adoption of kept model-lock leases, rest on the
clock-skew allowance rather than the fence: they hold only while the two
nodes' wall clocks differ by less than it. Shortening serve's TTL keeps both
sides of the bound in step (the holder stops at its TTL, the taker waits the
TTL plus the allowance), so only the allowance sets the tolerated clock
difference, and it stays 10 s. With renewal every 5 s, a healthy leader turns
unconfirmed only if a renewal takes over 10 s, or over 5 s right after a
failed one; measured on a GCS-backed team, the lease list a renewal runs took
at most 316 ms and the heartbeat-sized puts at most 2.4 s.

The gate is checked again where it matters (swamp-club#4581, F43). A commit
that passed it before the process stopped re-checks the lease's confirmation
inside its append stage, under the forwarded-commit lock, just before the
local append: an unconfirmed lease refuses it as `serve_not_leader` with
nothing landed, while a loss the renewal already saw keeps its
`datastore_v3_writer_fenced` refusal. A follower takes over no sooner than the
TTL plus the clock skew after the last confirmation, so a commit can still slip
through only if the process stops for that margin between the check and the
append. The WebSocket commit feed (`commits.head`, `commits.subscribe`) is
refused on an unconfirmed leader too (`followerRefusal`), so no member is fed
a commit the next leader's lineage never had; a confirmed leader's feed was
already bounded by its published mark. A commit whose replication confirm
fails with `writer_fenced` is answered `503` with its seq (may land); the
member's commit sink checks the current leader for its txnId, sends it again
under the same txnId when it is absent, and serve answers a re-send of a
landed txnId from the commit it landed, so the write lands once. Any `503`
may-land is re-sent under its txnId up to twice before the commit fails
(swamp-club#5089); one still unconfirmed is never counted landed from a read
of serve's partition in that command, and its failure is not retried under a
new txnId.

Serve stops waiting for a landed commit's replication in time for that 503 to
reach whoever is waiting (swamp-club#5317). The confirm's deadline is anchored
to the request's arrival as a follower's forward deadline is to its send:
`commitConfirmDeadlineAt` gives min(now + `CONFIRM_BOUND_MS`, arrival +
`FORWARD_COMMIT_RESPONSE_BASE_MS` − 1 s + the upload allowance for the request's
content length), and never less than now + 500 ms, so at least one sync round
runs. A commit whose stages before the confirm ran long is then answered a
may-land 503 the member rides out, rather than the member's reply-start
deadline running out into `COMMIT_MAY_LAND` exit 1. The shared sync keeps its
own 10 s; only each waiter's deadline moves. A member with a shorter
`SWAMP_SERVE_TIMEOUT_MS` can still time out first. The cost: on a serve that
stays slow, the command now fails with the same `COMMIT_MAY_LAND` after up to
the 60 s takeover ride-out instead of at 15 s. A ride-out past 5 s
(`RIDE_OUT_NOTICE_MS`) warns once in log mode why the command waits; json mode
keeps its one-document contract, as the lock-wait notice does.

Once serve has answered a commit may-land, from the single route or as an item
of `POST commits`, the member's sink keeps its outcome unknown until serve
settles it: a later re-send that serve answers with the commit (landed or
duplicate) lands it, and one serve refuses after looking its txnId up
(`stale_seq`, a `409` refusing the commit as it stands, a `403`) fails it as
that refusal. Any other answer, such as `serve_not_leader` from a node that
lost the lead before taking the re-send, or a re-send that never reaches
serve, once its wait has ended, ends the command may-land (exit 1, outbox entry kept), never as
nothing changed and never as landed from the copy, which a catch-up may have
brought the commit into (swamp-club#5160).

A leader whose datastore replicates pages `GET changes` and
`GET partitions/{p}/commits` only up to its published mark, the bound its
WebSocket feed already keeps, so no member's copy takes a commit the next
leader may never have. Past the mark `GET changes` answers `more: false`, as
a follower's bounded page does, and the partition route answers the head at
the mark, never below the seq the caller says it holds (`held`, else
`after`), which the caller would read as a rewind. A datastore that does not
replicate pages to its head as before. A member's own landed commit still
reaches its copy from the commit's reply, which serve sends only once the
commit is confirmed. Nothing waits on the leader's feed reaching its head:
the feed's catch-up ends at `more: false`, the lock's catch-up page is one
page, and a seq gap rebuilds on the `stale_seq` head within
`SERVE_SEQ_GAP_ATTEMPTS`.

With two nodes on one host, a test arrangement, the follower was not seen to
take a stopped leader's lease before the leader resumed; across hosts the
lease's TTL decides. This is left as it is.

A follower's access policy follows its copy (swamp-club#4207). On a bucket
the leader's commits land in the follower's own `commits.db` before its read
model catches up, so `ServeCommitEffects` applies a commit's effects (the
policy reload, the config check) only after the read model holds it. A
policy reloaded earlier would miss the grants those commits carry. Three
further rules keep a read from being filtered under a policy older than the
commits it pages:

- **Bounded pages.** A follower pages `GET changes` and `commits.subscribe`
  only to the last commit whose effects it applied
  (`ServeCommitEffects.appliedCursor`). A cursor never moves past a commit
  filtered under an older policy. Filtering by a grant that denies is still
  correct, and the cursor moves past those commits.
- **Replaced copy.** A lineage restore replaces the copy (a failover does
  this). The follower then goes on answering reads under the policy it last
  loaded, still bounded, and reloads once the refresh has rebuilt the read
  model. Reads continue through a takeover. A node that takes the lead on a
  copy replaced while it followed reloads its policy.
- **Unknown policy.** While a reload that access commits or a replaced copy
  asked for has failed and not yet succeeded, the follower refuses reads with
  the stale follower's retryable `503`. `wireFollowerPolicy` composes the
  effects, the bounded feed and this gate for serve.

**The leader's work.** Retention, server token GC, the continuation sweep,
v3 compaction and chunk sweeps, and the Litestream sidecar upkeep start only on
the leader; a follower starts them when it first leads. Grant config (`admins` and the
grant files) is applied only by the node that leads: at boot, and when it
takes the lead, where it re-reads its grant sources as they are then
(`GrantsDirectoryPoller.reconcileNow`), never its boot snapshot, which
would bring back a grant revoked since. At boot and on a reload it then
waits, bounded by the lock timeout, for the grant commits to be replicated and
published (swamp-club#4207). A follower restores the published head, and one
restored without the grants would start with none. A node taking the lead does
not wait: it enforces its grant config once committed and replicates it with
its next sync, while its lead steps go on (`GrantConfigPublish`, awaited only
at shutdown; swamp-club#5206). A new leader's first sync uploads a full image,
which on a large store outlasts the bound, and the wait never made
replication sooner. It is safe because commits replicate in order, so a
replicated prefix that holds a write holds the grants that authorised it, and
followers narrow before they widen (`PolicySnapshotLoader.narrowRelease`
applies a replicated deny at once and holds a widening for the leader's
release). A node taking the lead loads its policy once: its grant-config
reconcile writes without loading (`reconcileNow({ lead: true })`), grant
events' rebuilds are held (`PolicySnapshotLoader.holdRebuilds`), and the
"building the policy" step loads after the writes commit, so no release
offers a grant before it is committed. A reconcile that failed or was
deferred still ends in that load. Spans time each part
(`swamp.serve.lead.grant_config.*`, `swamp.access.grants_reconcile.*`,
`swamp.access.policy.build` with its queue wait, reads and compile, and
`swamp.serve.policy_release.write`). A new
lineage's first confirm logs its size, the copy's `commits.db`, and the time
since the lease was taken (`swamp.datastore.v3.lineage.first_image`). Serve's
own background confirms that do not finish warn that the change is committed
locally and replicates with the next sync. A node without the lease defers its
grants poller's reconcile (`"deferred"`), so the change is tried again at
the next poll and applied once it leads. A follower's collective refresh
writes nothing and still updates its own connections. A peer reconciliation
judged gone has its claim released once it is settled, since in team mode a
live peer keeps its instance id. When a node takes the lead
it settles what the nodes before it left (`settleLeftRuns`, the remote
reconciliation and the pending-run replay). The continuation sweep, the
reconciliation tick, cron fires and the grants poller check the lease on
each pass, so a leader whose lease was taken over does nothing in the time
before it notices and stops.

**The control plane.** Serve's control plane on a v3 datastore is
`v3ServeControlPlaneAt`: the datastore-wide control plane's namespaced
records (`ns/<namespace>/`, `ns/_/` solo), on a bucket and on a filesystem
datastore alike, beside but never among the lease's `writer/` records.
Heartbeats, active and pending runs, continuation and reconciliation claims,
fire records, token secrets, dashboard sessions and the leader record live
there, so `hasRemoteControlPlane` holds on every v3 serve and v2 HA's
machinery runs unchanged. A local resume takes its continuation claim there
too. The issue recommended records in `commits.db` instead; the `ns/` store
was chosen because followers must write their own heartbeats, it needs no
schema bump, and heartbeats do not go through Litestream. Settlements are
commits under the leader's fence, so a zombie leader cannot land them, and
the shared records need no fencing.

On its first start after the upgrade a checkout moves what its serve kept
in `.swamp/_control/` into the shared store, once
(`importCheckoutControlPlane`): pending runs, fire records, schedule pauses,
dashboard sessions, audit events kept in the control plane, and token
secrets as a set: the checkout claims the key slot atomically and moves its
values only when the store keeps its key. A local command that opens serve's
store runs the same import first, so a token command run before serve
restarts cannot make a key that strands the checkout's tokens. A
second checkout whose serve minted tokens under its own key keeps them in
its checkout, with a warning: they must be minted again. Local commands
that write what serve reads (`access token mint`, `rotate`, `reveal`,
`worker token create`, `workflow schedule pause` and `resume`) use the same
store (`localServeControlPlane`). Records are created only where absent, so nodes upgrading
together overwrite nothing. Token secrets now live in the bucket, as v2 HA's
do: anyone who can read the bucket's control plane can read them unless
serve.yaml names an external `token-secrets` key. Serve says so at every start on any
datastore whose control plane is shared, v2 or v3, while the key is the
co-located one (`coLocatedTokenKeyWarningFor`),
and says nothing once a `token-secrets` block keeps it in a vault.

**Judging other instances.** Only the leader runs work, so in team mode a
run any other serve instance left `running` is dead whatever its heartbeat
says: a demoted leader still heartbeats, but its commits are fenced.
`teamModeRunLiveness` gives the boot reaper an `isAlive` that is true only
for the leader itself, with `judgeForeignRows` so a tracker row another
instance left (#3962's quick restart, a row reopened under the old instance
id) is judged rather than trusted. Remote reconciliation counts a peer gone
when its heartbeat is stale or it still records active runs; a follower
records none, so its heartbeat is left alone. A peer the leader record names at a
fence above this node's is never gone: it took the lead from this node,
which has not noticed yet. Runs a CLI command started
carry no serve instance id and keep their pid check.

**Claims.** `datastore claim` names serve's address, and every node is
started with that `--address`, so a takeover is no change of owner. A node
with another `--address` is refused at start, follower or not, before it
waits (`datastore_claimed`).

**Known limits.**

- A step a remote worker runs for a leader that then loses the lead may
  finish on the worker; its result reaches the old leader, which cannot
  commit it, and the new leader settles the run `interrupted`. Forwarding
  results to the new leader is not done yet.
- A running follower whose commit feed is down restores its whole copy when the
  published head moved (about 4.5 s per GB). Litestream follow mode as a
  warm standby is a later step.
- A team runs one build on every node. A follower restores the leader's
  `commits.db`, and a follower whose commit store schema is older than the
  leader's refuses the restored copy ("upgrade swamp"), so it cannot follow
  until it is upgraded. Until it restores, a copy it already holds keeps
  following the feed, which leaves out the lease ops it would refuse
  (swamp-club#4168).
- A serve that loses its lease exits 75, single-node too: one stalled past
  its lease's TTL, so that another writer such as a CLI command took the
  lease, stops rather than following. Run under a supervisor, it starts
  again as a follower and leads once the lease is free. Before team mode it
  kept running with every commit refused until its renewal took the lease
  back.
- A single serve that starts while another writer, such as a CLI command,
  holds the lease no longer waits the lock timeout for it: it follows, and
  refuses writes with `serve_not_leader` until a tick takes the lease (up
  to 10 s after the other writer is done).
- The reconciliation tick and cron fires also check the live lease, so a
  leader whose lease was taken over and has not ticked since neither judges
  the new leader gone nor claims a fire.

### Team mode: forwarding and the commit feed (datastore rework Phase 5)

Before swamp-club#4120 a follower refused every write, so behind a load
balancer about half of a two-node team's writes failed and were retried,
and a follower's copy lagged the leader by up to a tick.

**An advertised address.** `serve --advertise-address <url>`
(`SWAMP_SERVE_ADVERTISE_ADDRESS`, `advertise-address:` in `serve.yaml`) is
this node's own http(s) origin as the team's other nodes reach it
(`normalizeAdvertiseAddress`: no path, query, credentials or wildcard host;
an explicit loopback address is accepted for a team on one host). The
leader record names it in place of the listener's address. A node that
advertises itself also trusts the team's names for Origin and Host checks:
the shared `--address`, which a forwarded browser session's Origin names,
and its own advertised address, which a follower forwarding to it puts in
Host. `serve --ca-cert` (`SWAMP_CA_CERT`, `tls.ca-cert`) adds the CA
certificates a node trusts when it calls the leader, as clients' `--ca-cert`
does: for forwards, forwarded client sockets and the commit feed's socket
alike. Serve reads the file at startup on every repository, so an unreadable
one is refused even where no leader link uses it.

**Proxy, don't impersonate.** A follower passes each write to the leader
with the caller's own credential, and the leader authenticates and
authorises the caller itself. A follower never asserts who the caller is,
so a compromised or misconfigured follower has no more access than its
callers. The leader record carries a proof, an HMAC of its instance, fence,
address and start under the team's peer key (below): a follower forwards
only to the address of a record that holds it, so whoever can write the
shared control plane, but not read the peer key, cannot redirect callers'
credentials to an address of their own. A record without it names the
leader but no address, and the follower refuses as before. `LeaderLink`
(`src/serve/leader_link.ts`) holds one HTTP client
per leader address, replaced when the record names another node; HTTP/2
carries every forwarded HTTP request over one connection. A datastore API
forward the leader has not started to answer within its forward deadline is
refused as
the retryable `serve_not_leader`, in flight, and the address's client is
dropped so the next forward opens a fresh connection. The deadline is a
datastore read, chunk check or lock call's `FORWARD_RESPONSE_BASE_MS` (7 s,
plus a lock request's `waitMs` up to `MAX_LOCK_WAIT_MS`), or for anything
else, a commit above all, `FORWARD_COMMIT_RESPONSE_BASE_MS` (serve's confirm
deadline plus 3 s), each plus the upload allowance. Each is under the
member's own deadline for the same request, so the member reads the refusal
rather than timing out first, and a stopped leader holds no forward until
the member gives up (swamp-club#4559). Other forwards (HTTP actions,
signals, delegation, webhooks) have no forward deadline: their routes wait on
their own, an action up to `ACTION_DEADLINE_MS`. Every forward,
HTTP or WebSocket, carries the team's peer token in `x-swamp-team-peer`
(the follower drops one a caller sent); a leader that verifies it against
its cached key treats the follower as a trusted proxy for that request and
keys its IP burst, rate limits and audit on the last `X-Forwarded-For`
entry, the caller's address as the follower set it
(`requestClientAddress`, swamp-club#4148). Without it, every connection a
follower forwards would spend the follower IP's 50-per-minute upgrade
budget on the leader, and a busy follower would see 429s on its forwards
and its own feed. A peer upgrade is checked before the IP burst, so a
follower's feed reconnects never spend it; a peer token that fails counts
against the burst and the per-credential limit. One place per surface
replaces the refusal:

- WebSocket requests: at upgrade the follower keeps the caller's credential
  (the bearer token, from whichever transport carried it, or the dashboard
  session cookie with its Origin) as connection-private state
  (`forwardCredentialOf`, read before the upgrade closes the request's
  headers). `FollowerForwarder` (`src/serve/follower_forwarder.ts`) opens
  one socket to the leader per client connection with it, on the first
  request the follower does not answer, and relays frames by id both ways.
  A cancel for a forwarded request, and one for a run id the follower does
  not have, goes to the leader. `FOLLOWER_FORWARDED_REQUESTS` (formerly
  `FOLLOWER_REFUSED_REQUESTS`) adds `run.attach`: runs execute only on the
  leader. Gates that run first on the follower (request limits, restricted
  commands) use its own fresh policy; the leader checks again, so they can
  only refuse, never widen.
- The datastore API, HTTP signal and cancel: after the follower
  authenticated the caller, the request goes to the leader unchanged, with
  `X-Forwarded-For` set to the caller's address (after the caller's own
  only when the follower runs with `--trust-proxy`, so a caller cannot name
  the address it is limited by). The leader reads the follower's entry
  when the team forwarding header verifies, so `--trust-proxy` is needed
  only for the load balancer in front of the nodes.
- Webhooks: the follower passes the delivery on as it came, raw body and
  headers, right after its size-limited read and before it verifies the
  signature or runs any extension hook. The leader verifies it with its own
  endpoint config, so the team's nodes need the same webhook config. A
  draining follower keeps forwarding, and a draining leader that hands its
  runs over queues a verified delivery in the control plane for the next
  leader rather than refusing it. Between leaders the follower holds a
  delivery no leader took for up to 8 s (see "Rolling a team" in
  `design/primitives/serve.md`).
- Workers: a worker's connection to a follower is relayed whole to the
  leader from its first RPC frame (its enrollment), so it joins the
  leader's pool. Its data-plane requests (`/data`, `/bundle`) are forwarded
  too: its session credentials live in the leader's memory.

**A takeover mid-request.** A forward that never reached the leader (no
address, connect, DNS or TLS failure) gets today's refusal. One that failed
after the request was sent gets the same code with `inFlight: true` and a
message that it may already have run; the CLI's `--json` error carries
`inFlight: true` too, and the CLI exits 1 for it rather than 75, so a script
that retries on 75 never sends it again. The follower never retries either.
The leader's own session closes (4003 revoked, 4002 expired) close the
client's connection the same way.

**`commits.subscribe`.** A WebSocket subscription on serve's commit log
from a cursor (`src/serve/handlers/commit_feed_handlers.ts`). It reads the
log with `changesSince`, then waits on the store's head-moved signal
(`SqliteCommitStore.onHeadMoved`) and sends each batch as it lands,
filtered per caller exactly as `GET changes` is: `CommitReadFilter`
(`src/serve/commit_read_filter.ts`), the changes feed's filter taken out
of the datastore API, built afresh per batch so a changed grant takes
effect on the next one. A subscriber names what its copy understands in
the payload's `features` (at most 16), as a datastore API request names it in
`x-swamp-datastore-features`: lease ops reach only a subscriber that names
`lease-ops`. A frame with no commits goes out at least every
5 s, so a subscriber tells a quiet feed from a dead one. A cursor below the
compaction point ends the stream with `commits_compacted` (load the base,
as for the 410); a subscriber further behind than its socket can buffer is
ended with a resumable `commits_lagged`. A subscription that stops on an
unexpected error ends with a resumable `commit_feed_failed` carrying the last
cursor, so its subscriber resubscribes. A subscription on a follower ends
with `serve_not_leader` once the follower's copy goes stale, as a new one
would be refused. `commits.head` answers the last
cursor the feed may send. A replicating leader sends only what it
published (`v3CommitFeedSource`'s bound): a commit not yet replicated could
be lost to a failover, and a node that applied it would hold a commit the
next leader never had. Confirmed writes publish at once; background commits
reach the feed with the next probe (at most 30 s), never later than the
lineage restore would have brought them.

**Followers follow the feed.** A follower subscribes to the leader with the
team's peer key (`TeamPeerKey`, `src/serve/peer_auth.ts`): one random key per
namespace in serve's encrypted control-plane vault, so a `token-secrets` key
protects it as it protects token secrets. A node reads the key at most every
10 s, whether the read finds the key, finds none or fails, and peer checks
made while a read runs wait for it, so failed peer tokens cannot drive vault
reads (swamp-club#4153). It uses the key it last read for at most 60 s more
while vault reads fail, so a key deleted during an outage stops verifying.
With the default co-located key, anyone who can read and write the datastore
can read the peer key and so sign a leader record of their own, which
followers would forward callers' credentials to: a team-mode serve (one with
`--advertise-address`, or one that finds another node leading) says so in its
start-up warning about the co-located key, and recommends the `token-secrets`
block. It is a warning, never a refusal, so a single node and existing
deployments keep working. A leader record is also trusted only at the lease's
current fence: a record an earlier leader signed, written back after a
takeover, gets nothing forwarded to its address, and the follower refuses
until the leader records itself at its fence. A peer socket may only read the
feed and its head; it skips the per-caller grant filter but keeps the
namespace one, cancels nothing but its own requests, and is refused everywhere
else, HTTP included, where the key is an unknown token. `FollowerFeed`
(`src/serve/follower_feed.ts`) applies each batch to the copy
(`applyV3LeaderChanges`): on a replicating datastore it appends each commit at
the leader's own cursor (`SqliteCommitStore.appendFromLeader`, so a cursor a
client read from either node names the same commit), then catches the read
model up; on one that does not replicate every node opens the same
`commits.db`, so it only catches the read model up. Every frame marks the copy
fresh (`ServeLeadership.markRefreshed`). Each apply step is tied to the socket
that delivered it: one the previous socket queued applies nothing and marks
nothing fresh once the follower follows another leader, and the tick stops the
feed before it restores, so nothing of the old socket is queued behind the
restore (swamp-club#4148). While the feed is current for the leader the record
names, a tick restores nothing. A new leader (another instance or fence), a
disconnect, a gap, a divergent commit (`FeedDivergedError`) or a compacted
cursor stops it: the next tick restores from the published lineage, which
holds everything the feed sent, and follows again from there. The feed keeps
the first cause of its failure (the socket's error, the close code, the
leader's refusal, a failed apply), and the log line of that restore names it,
as does the warning that a starting follower's `/ready` stays 503. A forwarded
client socket that fails logs its cause on the follower too; the client is
told only `serve_not_leader`. An upgrade the leader refuses over TLS reaches
the follower as a stream error without the HTTP status, so the leader's log
says why. A follower never
subscribes from commits of its own that no head acknowledged: its boot and
every refresh restore them away, and a copy whose restore of them failed opens
no feed. The 30 s
staleness bound stays.

**A restart follows from its own copy** (swamp-club#6449). The feed appends the
leader's commits to the copy, so the position its last restore recorded is
older than the head after any write, and a restart used to restore the whole
database even when it lacked nothing. A booting follower now keeps a copy that
is a prefix of the current lineage (`trailing`, in `decideLocalCopy`; the
conditions are in `datastore-litestream.md`) and follows the feed from the
copy's own cursor. Until the first frame applies the node is stale, and the
startup gate keeps it out of rotation and its credentials unchecked until it
holds the leader's head. With no feed, or a leader that names no trusted
address, `ServeLeadership.start` restores at once. A feed that fails, or a
leader that compacted past the cursor, leaves it to the next tick, which
restores as before. Only the boot does this: a running follower that loses its
feed still restores.

 Before a forwarded write's last reply goes back, the
follower waits (at most 5 s, and not at all while its feed is down) until its
copy holds the leader's head, so the caller reads its own write from that node
next.

**Commit effects replace the pollers.** `ServeCommitEffects`
(`src/serve/serve_commit_effects.ts`) watches every commit landing in a
node's copy and classifies it by partition (`commitEffectOf`): a grant,
group, token or worker reloads the access policy; the config or the extension
lockfile runs the config check (`ConfigPoller.pollNow`). A definition or
runtime record needs nothing: the read model's catch-up, which runs before
the pass, has already written its catalog rows, and a copy replaced behind
what was read was rebuilt by its restore. Invalidating the catalog here made
every follower refresh replay the whole history (swamp-club#4387). A copy
replaced behind what was read reloads the policy and runs the config check.
Before this, a follower loaded its policy once, at boot, so a grant revoked on
the leader went on allowing access on a follower.

**Serve-mode checkouts.** `workflow run` and `model method run` on a
serve-mode checkout watch serve's feed while they run (`watchV3ServeFeeds`,
stopped when the datastores close). The watch is a wake-up: when a frame
brings commits, the checkout's own catch-up reads them through the changes
feed, with its filtering, base loads and gaps. A feed that brings no frame, not
even its heartbeat, is pinged and then subscribed again (`watchConnection`). Short
commands need nothing new; serve never watches. It wakes only for what the copy lacks
(swamp-club#4457): the `commits.head` reply starts a catch-up only past the
feed cursor the copy has applied, since the command caught up just before it
started watching, and a frame whose commits this process sent itself
(`sentToServe`, the txnIds its sink forwarded) asks serve nothing, since the
commit's own read-back already put it in the copy: it only brings the read
model up (`catchUpReadModel`), so the next command does not pay for applying
this one's commits. A frame with another
writer's commit still starts one. A write then makes two catch-ups, the
writer hold's and the lock's, not four, and a later catch-up that meets the
command's own commit again in the changes feed appends nothing (`#append`
skips a seq the copy already holds).

Such a catch-up can run while one of the command's units is open, and the
feed brings back the commits the command itself sent, a mid-run checkpoint
among them (swamp-club#4249). The checkout's files already hold those
changes, or newer versions the open unit wrote since, which its own commit
reads from the files. So the handle notes the txnId of every commit it sends
to serve, before sending it, and while a unit of the checkout is open the
read model applies such a commit to its state and catalog but leaves its
files alone (`holdsOwnWork`). Noting it before the send covers a frame that
brings the commit back before serve's reply does. A txnId is forgotten once
the read model has committed the page that applied its commit
(`ownWorkApplied`), so the set holds only commits not applied yet, however
long the command runs. The note is in this process only: a second write
command in the checkout waits for the checkout's writer lease, and a reader
whose index is complete does not replay. Before, a frame bringing a workflow run's
first checkpoint could put the record back to `running` after the run saved
it `suspended`: the root committed `running` while the command printed
`suspended`, and serve refused to approve the run. Two rules keep the skip from
keeping work that never committed (swamp-club#4257). A unit that drops its work
reports the txnIds of the commits it sent, and the handle forgets them: its
files may hold later writes that never committed over those commits, so a
catch-up while another unit is open puts them back. And a recovery's replay
never asks: it puts back every file, also when a root that waits on it already
counts as open.

**Testing.** `integration/serve_v3_team_forwarding_test.ts` (a commit
through a follower lands as the caller; the leader decides; an unreachable
and a lost leader), `integration/serve_v3_team_ws_forwarding_test.ts`
(streams, cancels, an in-flight drop, a revoked session, a worker relay),
`integration/serve_v3_commit_feed_test.ts` (filtering, resume, compaction,
peers, a follower applying the feed),
`integration/serve_upstream_own_commit_replay_test.ts` (a catch-up while a
run's root is open leaves the run's later save for the root to commit, also
when it meets the checkpoint before serve's reply; a dropped save is still
put back to the checkpoint, by a recovery a root waits on and by a catch-up
while another root is open), and
unit tests beside each module.

### Team mode: claiming a datastore (datastore rework Phase 5)

Before swamp-club#4063, a v3 datastore that serve wrote could still be written
directly by any checkout holding storage credentials. The fenced writer lease
kept the log consistent, but a direct write skipped serve's authorisation:
grants, content checks and principal stamping. `swamp datastore claim` makes
serve the datastore's owner, and direct writers refuse.

**The owner record.** The owner is a one-row table in `commits.db`,
`datastore_owner`: serve's address, normalized as clients compare it
(`normalizeOwnerAddress` in `src/domain/datastore_v3/datastore_owner.ts`, no
credentials, query or fragment), the time of the claim, and the log's
high-water mark when it was written (the claim's log position, its
checkpoint). No SQLite checkpoint is forced: a replicated `commits.db` leaves
checkpoints to Litestream. The owner is serve's address, not one serve
process, so every node behind that address writes as the owner and a
failover is not a change of owner.

The table came with schema 10 (a no-op migration), so every swamp older than
this change refuses a datastore this binary has opened with
`datastore_v3_schema_newer` rather than writing past a claim it cannot see.
The upgrade is one-way: every checkout of the datastore upgrades together.
The earlier design put the owner in `_meta.json` with a compare-and-swap.
That needs a conditional write from every storage provider, and binaries
between swamp-club#4049 and this change would ignore it.

**Writing the claim.** `SqliteCommitStore.claimOwner(fence, owner)` and
`releaseOwner(fence)` write in their own `BEGIN IMMEDIATE` transaction and
check the writer fence inside it, as appends do: a writer that lost its lease
can neither claim nor release. A serve-mode copy is never claimed.

- With serve stopped, `swamp datastore claim --address <url>` (and
  `release`) takes the writer lease itself, in serve's checkout or any
  checkout bound to the storage. It catches the commit log up, then writes the
  owner. The closing sync replicates the row before the lease is let go.
- With serve running, the same commands go to serve (`--server`, or the
  address the environment or `.swamp.yaml` names, as `datastore status`
  routes) as `datastore.claim` and `datastore.release`. These are admin-only
  control-plane requests (`admin` on `access:*`), audited with the claimed
  address (normalized, so no credential reaches the audit log). Serve writes
  under its own fence and confirms the row replicated before it answers
  (`v3ClaimCommitLog` with `confirmReplicated`): the row is not a commit and
  moves no high-water mark, so the per-request confirmation would skip it.
- Claiming again for the owner's address writes nothing but confirms the
  claim as it stands is replicated (so a retry after a claim that was written
  but not confirmed is not acknowledged unconfirmed), and likewise a release
  of an unclaimed datastore. Another address is refused with
  `datastore_claimed` until the claim is released. A release removes a claim
  row it cannot read, and a claimer's hold never reads it.
- A serve records its own address, `serve --address` (`SWAMP_SERVE_ADDRESS`,
  `address:` in `serve.yaml`), and refuses a claim naming another, or any
  claim when it was started without one.

**Refusing direct writers.** `takeV3WriterHold`
(`src/infrastructure/datastore_v3/v3_repo_context.ts`) reads the owner after
it holds the lease and, on a bucket, once the copy is current, and before
outbox and interrupted-writer recovery lands anything. A claim that lands
while a writer waits for the lease is therefore seen, and the claim itself
needs the lease, so a writer that took it earlier commits before the claim,
never after. A refused writer gets `DatastoreClaimedError`
(`datastore_claimed`, a user error, exit 1). It names the owner and says to
set `serverAddress` or `SWAMP_SERVE_URL` and run `swamp auth server-login`.

- The hold's policy is `V3OwnerCheck`: a direct writer (the default) is
  refused, `datastore claim` and `release` pass as `claimer`, and serve's
  lifetime hold passes its `--address`. Serve writes a claimed datastore only
  when its address is the owner's, so a second serve, such as one started on a
  laptop holding credentials, is refused like any direct writer. An owner
  serve started without `--address` refuses to start and says to pass it.
- Serve checks the claim again before a commit whenever its fence moved since
  the claim last named it (a retake after a lost lease, or a move of the
  lease). A claim for another address written while serve's lease had lapsed
  stops serve committing until it is restarted with that address or the claim
  is released.
- A writer does not wait for a lease serve holds to be told so: before the
  lease it reads the claim from the file (the shared `commits.db`, or a
  bucket checkout's last copy, `SqliteCommitStore.peekOwner`, read-only). When
  that shows a claim it may not write under, it takes the lease without
  waiting, and a busy lease is refused at once with `datastore_claimed`
  instead of `datastore_v3_writer_busy` after the lock timeout. A free lease
  goes on to the check under it, which decides. A bucket checkout's copy can
  predate a release, so there the refusal says the claim was seen in this
  checkout's last copy while another process held the lease, and to run the
  command again once it is done.
- Reads stay allowed: read-only opens take no writer hold.
- A direct checkout's control-plane writes (join tokens, hub links, app
  approvals, schedule pauses, token secrets) take no lease, so
  `v3DirectControlPlaneAt` checks the claim before each write instead. It
  reads `commits.db` read-only and fails closed: an absent file or one from
  before owners is unclaimed, and any other read failure refuses the write
  while reads go on. Being outside the lease, it does not see a claim that
  lands between the check and the write. On a replicated datastore each check
  asks the published lineage again (`ensureV3CopyCurrent`'s `recheck`) and
  restores the copy when it is behind, so a long-lived process such as the
  dashboard sees a claim made after it started. A refresh that cannot finish
  (another process restoring the copy, a failed restore) refuses the write
  rather than reading the copy as last restored. A process holding a current
  writer lease skips this: claims are written under the lease, so none can
  land while it holds it.
- Serve-mode checkouts are unaffected: they never write storage, and serve
  writes as the owner.
- A checkout's commits still in its outbox when the claim lands stay there:
  its next direct write is refused before recovery lands them. Moving to serve
  does not carry them over: a serve-mode checkout has a copy root of its own
  and never reads the old copy's outbox. So on a replicated checkout the
  refusal says how many such commits there are and the outbox they stay in
  (`countPendingOutboxEntries`, read-only), that they land only after a
  release and a direct command, and that they are not sent through serve. To
  keep them, release, run a command directly, then claim again, or redo the
  work through serve. The refused command itself still changed nothing. On a filesystem datastore the
  outbox sits beside the shared `commits.db`, so the claim's own hold lands a
  dead writer's prepared commits before the claim.

**Releasing.** `swamp datastore release` removes the row, and direct
writing works again. With the owner serve gone for good, a direct release
with serve stopped is the way out: it needs only the writer lease, which the
dead serve's lease expires into. To move the owner to a new address, release,
then claim for the new one.

**What a claim cannot do.** It makes direct writers refuse honestly. It
cannot stop a modified client that holds storage credentials, and a direct
release needs nothing a laptop with credentials lacks. Removing storage
credentials from laptops and CI is the operator's step.

**Testing.** `integration/datastore_v3_claim_test.ts` covers the refusal,
reads, the owner and other serves, release, a claim through serve's handler
while serve holds the lease, and serve stopping after a claim for another
address under a moved fence. Its two race tests run the other writer in a
Worker: one holds the lease when the claim is asked for and commits before it,
and one waits for the lease while the claim lands and is refused, which fails
when the check moves before the lease. `datastore_v3_litestream_restore_test.ts`
checks that a claim reaches the next machine's restore, and
`datastore_v3_outbox_test.ts` that a dead writer's prepared commit lands
before the claim and nothing after it.

### Foreign Catalog Export/Pull (Phase 6)

In a giga-swamp, each namespace publishes `.catalog-export.json` after each
push: a flat JSON array of its catalog rows. Foreign catalog pull fetches other
namespaces' exports and upserts them into the local catalog.

**Interface methods** (optional on `DatastoreSyncService`):

```typescript
exportCatalog?(namespace: string): Promise<void>;
pullForeignCatalogs?(namespaces: readonly string[]): Promise<CatalogExportEntry[]>;
fetchForeignContent?(namespace: string, relPath: string): Promise<Uint8Array | null>;
```

- `exportCatalog`: writes `{namespace}/.catalog-export.json` to the remote.
- `pullForeignCatalogs`: fetches exports from named namespaces, returns rows.
- `fetchForeignContent`: downloads one file from a foreign namespace.

**Catalog backfill** uses `bulkUpsert(rows)` (INSERT OR REPLACE) to merge the
on-disk walk into the catalog, keeping rows the walk cannot see (e.g. lazily
hydrated remote data). Foreign rows go through `bulkUpsertForeign`, which
records a `foreign_synced:{namespace}` timestamp in `catalog_meta`.

**An export speaks only for its own namespace** (swamp-club#3636). Each row
carries a `namespace` field, and the catalog key starts with it, so a row that
named another namespace would replace that namespace's rows — the reader's own
among them, with its tags (`_swamp.sensitiveFields` included), latest flags and
provenance. Readers trust `namespace` to tell their own rows from foreign ones:
`data.latest` resolves sensitive vault references only for own rows, and serve
GC reaps only own rows. So the pull enforces the rule in three places:

- `parseForeignNamespaces` (`src/domain/data/foreign_catalog_export.ts`)
  checks `--namespaces` before the provider is contacted. Each value must be
  shaped like a namespace, and none may be the reader's own namespace, taken
  from `namespaceFromResolver` (the value that stamps its own rows).
- `storeForeignCatalogEntries` ignores any entry the provider returns for a
  namespace that was not requested. Of each export, it keeps only the rows whose
  `namespace` is the pulled namespace (`acceptForeignExportRows`), dropping rows
  that claim the reader's namespace, the empty solo namespace or a third one,
  and it warns with the count. The JSON output reports dropped rows per namespace
  as `rejectedRows` and ignored exports as `ignored`.
- `bulkUpsertForeign` refuses an empty namespace, and any row whose namespace
  differs from the one it is storing, before it writes anything.

The rule stops one namespace's export from speaking for another. It does not
protect against anyone who can write into the reader's own bucket prefix: that
prefix is guarded by the datastore's access control (bucket policies), not by
swamp. Rows forged into a catalog before the rule existed stay until the catalog
is rebuilt: delete `.swamp/data/_catalog.db` so the next query backfills it from
disk, then pull again.

**On-demand content fetch** (Phase 6d): when a cross-namespace CEL expression
reads `attributes` whose content is not local, the `DataQueryService` calls
`fetchForeignContent` through the `ForeignContentFetcher` its data repository
carries (`UnifiedDataRepository.fetchForeignContent`). The fetcher travels with
the repository, as the lazy-hydration hook does, so a query service built from
a repo context's repository can fetch wherever it is built: every repo context
constructor wires it from the sync service, and the paths that build a
repository of their own (workflow runs, `workflow evaluate`, `behavior
evaluate`, `behavior validate`) are handed it.

Every reader hydrates a foreign JSON record: `query()` (before projection, so a
`select` over `attributes` sees them, and after the `include` filter, so a
record the caller may not read is never fetched; a `select` that reads no
`attributes` fetches nothing) and `getLatestRecord`, which serves a
namespace-prefixed `data.latest()`.

The path fetched is built from the foreign row's namespace, behavior type,
behavior id, data name and version. Those fields are the other namespace's to
write, so a row is fetched only when each is a plain path segment: one holding
`..`, a separator or nothing at all could name an object outside that
namespace's data tree, and is left with empty attributes. On v2 a `select` that
reads `content` rather than `attributes` still sees no bytes for a foreign
record (on v3 the local fetcher fills it: "Reading another namespace" under
"v3 opt-in", swamp-club#3691), and
a predicate over a foreign record's `attributes` is matched before hydration,
against empty attributes.

A fetched body is cached in memory by the service, up to a fixed number of
bodies, and never persisted. Missing content or an error leaves attributes
empty and is not cached, so the next read tries again.

Foreign attributes are returned as stored. Sensitive fields holding vault
references are not resolved: the record's tags and values are the other
namespace's to write, and must not choose which of the reader's secrets are
read.

**CLI**: `swamp datastore catalog pull --namespaces infra,security` pulls
foreign catalog metadata from those namespaces.

### Reading one remote file (`fetchContent`)

Every other read in the sync contract replaces the local copy: `pullChanged` and
`hydrateFile` write into the cache and overwrite a local file that differs from
the remote, including one with a change not pushed yet. `fetchForeignContent`
writes nothing, but it always prefixes its key with a namespace and is for
another namespace's data. `fetchContent` is the read that leaves the cache
alone, for a caller that has to compare its cached copy of a file with the
remote one before acting on it (swamp-club#3159):

```typescript
fetchContent?(relPath: string, options?: DatastoreSyncOptions): Promise<Uint8Array | null>;
```

- It resolves to the file's bytes, or `null` when the remote has no such file.
  Any other failure rejects, so a caller never mistakes an unreachable remote
  for a deleted file.
- It writes nothing locally: no cache file is created, replaced or removed, and
  no dirty state or pull watermark changes. A differing local file is neither
  returned nor consulted, and its pending push stays pending.
- `relPath` is cache-relative and forward-slash-normalized, as for `hydrateFile`.
  The cache mirrors the remote layout (see
  [Namespace prefixing](#namespace-prefixing-giga-swamp)), so with a namespace
  the path already starts with `{namespace}/` and the implementation must not
  add it again. `options.namespace` is the calling repository's namespace; when
  it is unset the datastore has none and the path is read from its root.
- A `relPath` that is absolute or has a `..` segment is rejected.
- The returned bytes must not be kept in instance state, since the sync service
  lives as long as a `swamp serve` process. The whole file is held in memory, so
  the method is meant for small files such as run records.

The method is optional and has no `SyncCapabilities` flag: core treats its
presence as the capability. `swamp serve` calls it to compare its copy of a
run record with the remote one before it resumes a suspended run by itself
(`runRecordCurrencyOver` in `src/cli/repo_context.ts`, swamp-club#3108; see
"Continuation claims" in `design/primitives/workflows.md`). `assertSyncServiceRoundTripConformance` checks an
implementation with its `fetch-content`, `fetch-content-error` and
`fetch-content-namespace` cases, and
`createInMemoryRemote` implements the method for tests.

### Lazy Hydration

With `hydrationStrategy: "lazy"` on a custom datastore, the initial pull fetches
only metadata files (`metadata.yaml`, `latest` markers, partition indexes) and
skips content files (`raw`) under `data/`. The catalog is fully visible, so
`data list`, `data query` and CEL expressions work at once, while the costly
content download waits until needed.

#### How it works

1. **Setup/initial pull**: the extension's `pullChanged` filters by suffix.
   Under `data/`, files ending `/metadata.yaml` or `/latest` are downloaded.
   Files ending `/raw` are skipped, but their parent directories are created so
   the catalog backfill walker (which uses `readdir`) finds the version
   directories. Files outside `data/` (outputs, workflow-runs,
   definitions-evaluated) have no metadata/raw split and are downloaded fully.
2. **Behavior runs / workflow runs**: `acquireModelLocks` does a scoped pull via
   `pullChanged({ context })`. It reads the partition file, sees `raw` missing
   locally, and downloads it. A read or list run pulls the same way without the
   lock (`pullModelsUnlocked`, see "Lock Lifecycle"). That pull covers only the
   step's own behavior, so it is not what makes another behavior's data
   readable; see "Expression reads" below.
3. **`data get` and `data query` (read-only, no sync)**: every read of a
   content file goes through the repository's content-ensuring step (below),
   which downloads a missing `raw` through the `HydrateFileHook`. `data query`
   reaches it through `DataQueryService.query()` (see "`getContentSync`
   limitation" below).
4. **Expression reads**: before a CEL expression is evaluated, its context
   downloads the content the expression reads synchronously (see "Expression
   reads" below).

#### Content-ensuring step

`UnifiedDataRepository.ensureContentLocal()` makes a version's `raw` local and
current before it is read; `getContent()`, `stream()` and `append()` go through
it (swamp-club#3178). With a `HydrateFileHook`:

- A missing `raw` is downloaded.
- A `raw` shorter than the size its `metadata.yaml` records (or the size the
  caller passes, such as a catalog row's) is downloaded again, replacing the
  local copy. `append()` rewrites the latest version's `raw` in place, and a
  metadata-only pull brings the new `metadata.yaml` but skips the `raw`, so
  the old bytes would otherwise be served as current. A local write never
  leaves `raw` short: `append()` writes `raw` before `metadata.yaml`, and
  `save()` writes `metadata.yaml` first while `raw` is still absent.
- A copy still short after the download is the remote's own (another host's
  push uploaded the metadata but not yet the content). It is accepted and used
  for `ACCEPTED_SHORT_CONTENT_TTL_MS` (30 s) per repository instance, then
  downloaded again on the next read. `isContentAcceptedSync()` tells
  synchronous readers whether a short local copy is the accepted one.
- `append()` refuses to append unless the content is current, so it never
  writes after a missing or stale prefix.

The result is `current`, `acceptedShort` or `missing`. Without a hook the step
reports `current` without looking, and callers read the file as before. The
locked repo contexts wire the hook for any custom datastore whose provider
implements `hydrateFile`, whatever its `hydrationStrategy`, so the size check
applies there too; it costs a stat (and a metadata read when the caller has no
size), and a download only for a missing or short `raw`.

Limits: a size check catches growth only, so a reused version number whose new
content is the same size or larger is not detected. And if a metadata-only pull
overwrote an unpushed local `metadata.yaml` for a version number that collided
across hosts (behavior locks prevent this), the size check would replace the
unpushed `raw` too.

#### Expression reads

The behavior map's `model.<name>.resource` and `model.<name>.file` and
`file.contents()` read the cache synchronously, so they cannot download
(swamp-club#3179). Before an expression is evaluated, the data namespace's
`prepare(expression)` makes their content local:

- `analyzeExpression()` reports, as `syncDataReads`, which behaviors the
  expression reads through those readers (by name or definition id, dot or
  bracket, through `cel.bind` aliases) and which of `resource` and `file` it
  reads. A resource spec or instance selected by literal key
  (`model.<name>.resource.<spec>.<instance>`) is reported as that spec or
  instance; a computed key, or any other use of the resource map, reports the
  whole map. `model.<name>.execution` (run outputs) is not lazily hydrated and
  is left out.
- For each, the latest text resources of the specs and instances read (other
  content types are never read) or the files of the specs read are ensured,
  each read once per context. A read of the whole map covers its specs and a
  spec its instances; instances never ensured load from whatever is local,
  which on a lazy datastore is no content.
- If the behavior's maps were already loaded empty by an earlier synchronous
  read, the items whose content changed are updated in place. Records a step
  merged in during the run were written locally, so they are never changed.
- A download error fails the evaluation, as it fails `data get`.

`CelEvaluator.evaluateAsync()` calls `prepare` before every expression. The
synchronous passes call it first too: the available-expression pass at step
execution (`execution_service.ts`) and `workflow evaluate`'s evaluation loop and
forEach expansion (`libswamp/workflows/evaluate.ts`).
`createWorkflowEvaluateDeps()` takes the repository context's hook, so `swamp
workflow evaluate` and serve's evaluate handler never save an empty value into
the evaluated workflow. `prepare` also resolves the definitions behind the
behavior names an expression passes to the data accessors (swamp-club#3029); in
a light context, which has no behavior map, that is all it does.

Not covered: a behavior named by a computed key (`model[self.name]`), and data
the behavior map finds by orphan recovery (`findAllGlobalSync`, data under other
coordinates tagged with the behavior's name).

#### `HydrateFileHook` contract

`HydrateFileHook` mirrors `MarkDirtyHook`: a thin callback injected into
repositories so they need no handle on the sync service. Repositories pass an
absolute path. The composition root in `repo_context.ts` wraps
`DatastoreSyncService.hydrateFile` with path normalization (absolute to
cache-relative, forward slashes). As with `MarkDirtyHook`, repositories never
convert paths themselves.

- Wired in `requireInitializedRepo`, `requireInitializedRepoUnlocked` and
  `requireInitializedRepoReadOnly`. The read-only variant creates a lightweight
  sync service with no lock, only for single-file downloads.
- Wired in `WorkflowExecutionService` → `DefaultStepExecutor` via the
  `RepositoryContext.hydrateFile` field, so workflow steps on serve can hydrate
  lazy content during `readResource` calls.
- Returns `true` if the file was downloaded, `false` if it is not on the remote.
- Core verifies a `true` result. If the path is inside the cache and no file
  is there, the wrapper logs a warning and rejects with
  `HydrateContractViolationError`, which names the datastore type, the
  cache-relative path it was given and the absolute path core read
  (swamp-club#2477). A datastore that hydrates to the wrong place therefore
  fails as a contract violation, not as a bare "No such file or directory".
  Paths outside the cache are not checked.
- Implementations MUST write atomically (tmp + rename) so concurrent readers
  never see a partial file.
- Implementations MUST replace a file that already exists at the path with
  the remote's copy: core hydrates a local `raw` that is shorter than its
  metadata records (see "Content-ensuring step"). One that skips existing
  files leaves the stale copy, which core then uses as the remote's short copy
  for `ACCEPTED_SHORT_CONTENT_TTL_MS`.

#### `getContentSync` limitation

`getContentSync()` is synchronous and cannot call the async `HydrateFileHook`.
Its callers:

- `data_record_mapper.ts` (`fromRow`): loads attributes/content for query
  predicates, `select` projections and results. A body shorter than the row's
  size that the repository has not accepted is reported as missing and not
  parsed, so the async query downloads it (swamp-club#3178).
- `model_resolver.ts` (`dataToRecord`): runs after `prepare` (the behavior map)
  or `ensureContentLocal()` (`data.latest()`).
- `data_query_service.ts` (`projectedContent`): the `querySync()` projection
  path, which cannot download.
- The composite and in-memory repositories, which delegate to it.

`integration/content_read_path_rules_test.ts` pins these callers and every
function that opens a content file by its path, so a new reader that skips the
content-ensuring step fails a test.

The async `DataQueryService.query()`, which backs `data query`, serve's
`data.query` and extension `queryData`, works around it. `fromRow` reports a
needed body that is not on local disk, and `query()` downloads those rows
through the async `getContent()` and matches again, until no row is left
untried (swamp-club#2962). Only own-namespace rows whose body the predicate,
the `select` or the results needed are downloaded, and rows the caller's
`include` filter rejects never are, and a row is downloaded at most once
per query, across serve's `include` batches too. A row whose body is absent
remotely too is returned with empty attributes, as `data get` returns that
item without content. A download error fails the query, as it fails
`data get`; before swamp-club#2962 such a row silently matched as empty.

A downloaded row can stop matching a predicate it matched while empty (for
example `!has(attributes.x)`), so under a limit a later pass can reach rows
an earlier pass never evaluated. Only when a pass after a download reaches
rows not yet tried does `query()` double the limit it collects under, then
one last pass applies the caller's limit. That keeps such predicates to
log(rows / limit) passes, with body reads linear in the rows scanned rather
than one full rescan per limit window. Downloading the bodies of rows that
are only being returned does not change which rows match, so it never widens
the window: a metadata predicate under a limit downloads only the rows it
returns (serve's `include` path matches in batches of four times the limit,
so up to that many). `integration/data_query_get_parity_test.ts` holds
`data query` to `data get` on filesystem, full-hydration and lazy
datastores.

The locked repo contexts wire `hydrateFile` for any custom datastore whose
provider implements it, whatever its `hydrationStrategy`. On such a
datastore, a catalog row whose body is gone locally (deleted, or a write
that never finished; `filterStaleRows` is off) costs one remote lookup per
query that needs its body, where before it matched as empty.

`querySync()`, behind CEL `data.query()` in a synchronous context, cannot
download. The `model_resolver.ts` path relies on `prepare` (see "Expression
reads"), not on the scoped pull, which covers only the step's own behavior.

`DataQueryService.getLatestRecord()`, the lookup behind `data.latest()`, checks
that a catalog row still has content before trusting it while the catalog is
unpopulated (every datastore sync invalidates it). The check uses the async
`getContent()`, so on a lazy-hydration datastore it downloads the `raw` file
instead of mistaking a metadata-only row for a stale one. A row whose content
is also absent remotely is still stale (swamp-club#2288). Before it maps the
row it returns, on every branch, it ensures the row's content with the row's
size, so its attributes are never read from a missing or stale body
(swamp-club#3179).

`DataRecord.path` from `data.latest()` / `data.version()` must name a present,
current file, so those lookups ensure the content with the record's size. If
the file is still absent, or hydration throws, `path` is `""`. List lookups
(`data.findBySpec()`, `data.findByTag()`, `data.query()` record results) only
stat and clear missing paths. They never download, so a metadata query cannot
pull every matching `raw` file.

Through the `data_record_mapper.ts` path, `data query` predicates on
`attributes` or `content` of un-hydrated data see `null`. This is a documented
limitation of lazy hydration. Queries filtering only on metadata fields (tags,
version, owner, etc.) work.

#### Configuration

- `CustomDatastoreConfig.hydrationStrategy`: `"full"` (default) or `"lazy"`.
- `SyncCapabilities.lazyHydration`: advertised by extensions supporting
  selective pull and single-file hydration.
- `DatastoreSyncService.hydrateFile`: optional; omitted by extensions without
  lazy hydration. Core wires the `HydrateFileHook` only when
  `hydrationStrategy === "lazy"` and the service implements `hydrateFile`
  (`src/cli/repo_context.ts`).

### Index

> **Extension design.** This and the next three sections describe the
> `@swamp/s3-datastore` extension; none of it is implemented in this repo.

A metadata index (`.datastore-index.json`) tracks every file in the S3 bucket.
It is a JSON manifest mapping relative paths to size and last-modified time. It
is fetched once per command, with a short local cache TTL to avoid refetching
during rapid command sequences.

### Change Detection

> **Extension design** (`@swamp/s3-datastore`), not implemented in this repo.

Changes are detected by comparing `stat.size` and `stat.mtime`:

- **Pull**: downloads remote-index files that are missing locally or differ in
  size.
- **Push**: uploads cache files that are new or differ from the index in size or
  mtime.

There is no content hashing. The write paths (`atomicWriteTextFile`,
`Deno.writeFile`) always update mtime, so rewrites are detected even when size
is unchanged.

### Transfer Concurrency

> **Extension design** (`@swamp/s3-datastore`), not implemented in this repo.

Pull and push transfer files concurrently in bounded batches. Overlapping S3
round trips speeds up syncs with many files; the limit avoids overloading the
network or hitting S3 rate limits.

### Offline Operation

> **Extension design** (`@swamp/s3-datastore`), not implemented in this repo.
> Core's own contribution is the sync timeout above and the diagnostics in
> `src/infrastructure/persistence/sync_error_diagnostic.ts`.

If S3 is unreachable, pull and push warn and continue against the local cache.
Data is pushed on the next successful connection.

## Concurrency Control

Both backends use a distributed lock against concurrent writes. Write commands
take it at start and release it at end, on success or error. Read-only commands
(`requireInitializedRepoReadOnly`) skip it and can run alongside writes. This is
safe because every write goes to a temp file that is then renamed into place
(`atomicWriteTextFile`), so reads never see partial or corrupt files.

### DistributedLock Interface

```typescript
interface DistributedLock {
  acquire(): Promise<void>;   // Acquire lock, start heartbeat
  release(): Promise<void>;   // Release lock, stop heartbeat
  withLock<T>(fn: () => Promise<T>): Promise<T>;
  inspect(): Promise<LockInfo | null>;  // Read without acquiring
  forceRelease(expectedNonce: string): Promise<boolean>;  // Breakglass delete
}
```

`forceRelease` re-checks the lock's nonce just before deleting and returns
`false` if the holder changed. That shrinks the TOCTOU window to the gap between
the final read and the delete. It is the breakglass primitive behind
`swamp datastore lock release --force`, and `acquireModelLocks` uses it to
clear stale global locks seen while taking per-behavior locks (see "Lock
Lifecycle" below).

Lock metadata (`LockInfo`) is stored as JSON:

```json
{
  "holder": "user@hostname",
  "hostname": "hostname",
  "pid": 12345,
  "acquiredAt": "2026-03-10T12:00:00.000Z",
  "ttlMs": 30000,
  "nonce": "a1b2c3d4-e5f6-7890-abcd-ef1234567890",
  "process": {
    "host": "hostname#pid:[4026531836]",
    "bootId": "boot-id:9faebc63-1b26-4f6b-a1c7-c2a00c115a07",
    "startTime": "linux-ticks:7405286"
  }
}
```

`process` is the holder's process identity, the same value the v3 writer lease
records. It places `pid` on the kernel that assigned it. `FileLock` writes it;
extension locks and an older swamp's do not, so it is optional.

### Extension Locks

> **Extension design.** The S3 mechanism below is the
> `@swamp/s3-datastore` extension's design, not implemented in this repo.

Extension datastores supply their own `DistributedLock` via
`DatastoreProvider.createLock()`. For example, `@swamp/s3-datastore` takes the
lock atomically with S3 conditional writes (`PutObject` with
`If-None-Match: *`) and keeps it alive with a background heartbeat.

### FileLock

Uses advisory lockfiles (`Deno.open({ createNew: true })`) for atomic
check-and-create. In solo mode the lockfile is `{datastorePath}/.datastore.lock`.
A background heartbeat rewrites it with a fresh timestamp. Stale locks are
removed and the acquire retried. A lock is stale when either:

- its holder is gone: `judgeRecordedProcess` places the recorded `process` on
  this kernel (same host, pid namespace and boot) and finds the pid absent, a
  zombie, or started at another time; or
- its holder has not rewritten it for the TTL.

For a holder alive on this kernel the second rule is `acquiredAt + ttlMs < now`,
since both sides read one clock. A pid and an `acquiredAt` from another kernel
say nothing here, so a holder on another host, in another container (even one
sharing this host name) or from another boot is judged by how long its file has
gone unwritten (swamp-club#6569). So is a record with no identity, as an older
swamp writes. `FileLock` compares no two hosts' clocks: when a waiter first sees a
record it creates a file beside the lock and subtracts the two mtimes, both
stamped by the filesystem, and from then on counts on its own monotonic clock
until the record changes. The age at first sight is what lets a caller that
waits less than the TTL, or tries once, reclaim a lock whose holder crashed
earlier. Where it cannot be read, the record must stand still for the whole TTL
under one waiter. A mount that stamps mtimes with each client's clock brings the
hosts' clocks back into it. The waits on the global lock in `repo_context.ts`,
and a structural command's drain of behavior locks, are separate from this and
still compare `acquiredAt` with this host's clock.

A live holder keeps its lock only while its heartbeat runs. The heartbeat
rewrites the file every third of the TTL, so a holder paused just before one is
due has two thirds of the TTL left, about 20 seconds by default, before another
host may take the lock. A pause can be a stopped process, a suspended machine or
a stalled mount. A holder on the same kernel is held to the same limit. Clock
skew does not use up that margin on the path above.

A holder that finds its file gone or naming another nonce has lost the lock
(`FileLockOptions.onLost`). A file that cannot be read, or holds no record,
proves nothing: that heartbeat is skipped and the next one looks again. The
heartbeat reports a loss while the run works, which cancels a CLI run through
`ModelLockResult.leaseLost`, as a lapsed lease at serve does. `flush` and `push`
read each file once more, since a run can end before its next heartbeat. Either
way the run fails with `ModelLockLostError` (`model_lock_lost`), worded for data
that was kept, as a filesystem datastore has nothing to discard. This reports an
overlap and shortens it; it cannot undo one. Serve's own runs are not cancelled:
a step fails at its flush, and a method run whose answer was already sent has
the loss logged. `release` leaves a file that names another holder.

The cost is that a lock whose holder just crashed elsewhere is waited on until
its TTL passes, 30 seconds by default, where one that crashed on this kernel is
taken over at once. An older swamp still probes the pid whatever the host, so
every host sharing a datastore needs the newer one.

A new lockfile exists before its content is written, and a heartbeat that
rewrites the lockfile in place (an older swamp's, or the Windows fallback when a
rename is refused; otherwise the file is replaced whole, see "Hand-offs and
re-keying") leaves it briefly empty, so a reader can find a held lock's file
empty or partial. A lockfile that exists but cannot be read therefore counts as
held until its mtime is older than the TTL. `readLockFileState` in
`file_lock.ts` is the one definition of that rule: the acquire path backs off,
`inspect()` returns a placeholder `LockInfo` with an unknown holder and no
nonce, marked `holderUnknown`, and the structural drain (`waitForPerModelLocks`)
counts the lock as held. `swamp datastore lock release` does not call
`forceRelease` on a `holderUnknown` lock: it reports that the lock is being
written and to retry. `swamp datastore lock status` shows a global lock in that
state as locked without a PID or hostname; its per-behavior scan
(`scanModelLocks`) still skips an unreadable per-behavior lock file. Reading
such a file as no lock would let a writer and a structural command run at the
same time (swamp-club#3148).

With a `namespace` set, `datastoreGlobalLockOptions` returns
`{ lockKey: ".datastore.lock", namespace }`. `FileLock` and the remote lock
providers (S3, GCS) put the key under `{namespace}/`, at
`{datastorePath}/{namespace}/.datastore.lock`. Repos on different namespaces of
a shared datastore then never contend on structural commands, and IAM
credentials scoped to the namespace prefix can reach the lock. Only the lock
path changes; the lifecycle below is the same.

Per-behavior lock keys are namespaced too:
`{namespace}/data/{type}/{modelId}/.lock` with a namespace,
`data/{type}/{modelId}/.lock` without. The `modelLockKey()` helper in `lock.ts`
builds the key; `createModelLock` and `acquireModelLocks` read
`config.namespace` to pass it through. `parseModelLockKey` is unchanged: callers
strip the namespace from filesystem-relative paths with `stripNamespacePrefix()`
before parsing.

A workflow run's claim is a lock of its own:
`{namespace}/workflow-run-claims/{runId}/.lock`, built by `workflowRunLockKey()`
in `lock.ts` and created by `createWorkflowRunLock` in `repo_context.ts`. It
uses the per-behavior lock's retry settings, since it is held only for one load,
decision and save of the run record (a resume's take-over also restores the
run's sensitive values under it, which can read a vault). The file is named
`.lock`, the one name sync never transfers. The key is outside `data/`, so
`parseModelLockKey` rejects it and the structural commands' drain does not wait
on it, and outside `workflow-runs/`, so the run repository never reads it. See
"Run claims" in `design/primitives/workflows.md` for what takes it.

The writers of one server token share a lock as well:
`{namespace}/server-token-locks/{sha256(name)}/.lock`, built by
`serverTokenLockKey()` and created by `createServerTokenLock`
(`src/infrastructure/persistence/server_token_lock.ts`). The key holds a
digest of the token name rather than the name, because the name arrives from a
client before any definition has validated it. Like the run claim it uses the
per-behavior retry settings, is named `.lock`, and sits outside `data/`. It is
taken before a per-behavior lock, never after. See "Tokens" in
`design/primitives/serve.md` for what takes it.

### Lock Timeouts and Retries

The default lock timeout is **60 seconds** (`DEFAULT_LOCK_TIMEOUT_MS`). That is
enough for most workloads, because per-step locking gives each method step
a fresh timeout.

`SWAMP_LOCK_TIMEOUT_MS` overrides it (`LOCK_TIMEOUT_ENV_VAR` in
`datastore_config.ts`). The first positive value wins:

1. Per-invocation override (internal; no CLI flag currently exposes it)
2. `SWAMP_LOCK_TIMEOUT_MS` env var (must parse as a positive integer)
3. `DEFAULT_LOCK_TIMEOUT_MS` (60,000 ms)

Invalid env values (non-numeric, zero, negative) are silently ignored.

Every lock creation site gets the resolved timeout: per-behavior locks
(`createModelLock`), global datastore locks (`createDatastoreLock`), and inline
locks in `requireInitializedRepo` and the flush paths. Custom providers receive
`maxWaitMs` in `LockOptions`; honouring it is up to them.

**Extension lock timeouts.** Extensions cannot import core's
`LockTimeoutError`, so they throw their own error. The S3 and GCS datastores use
`code: "LOCK_TIMEOUT"`. `datastoreKindAdapter` wraps each extension's
`createProvider`, so every lock its providers create passes through
`withCoreLockErrors` (`distributed_lock.ts`). That translates any rejection
whose `code` is `lock_timeout` in any case into the core `LockTimeoutError`.

As a result, a lock timeout on an extension datastore gets the same treatment
as a filesystem one: exit code 75, `"code": "lock_timeout"` in `--json`
output, no stack trace, and serve's `lock_timeout` client error. The
translation needs `lockKey` and `waitedMs` on the error, and
`assertLockTimeoutConformance` in `@swamp-club/swamp-testing` holds extension
locks to that shape (swamp-club#2553).

**Retry backoff.** `FileLock.acquire` uses jittered exponential backoff. It
starts at `retryIntervalMs` (default 1 second), doubles per attempt up to
`maxBackoffMs` (a `FileLock`-only option, default 8 seconds), and adds ±25%
jitter. Each sleep is clamped to the cap and to the remaining budget, so the loop
never overshoots `maxWaitMs`.

Per-behavior locks (`createModelLock`) start at 25 ms and cap at 250 ms. A
workflow step holds its behavior's lock for the whole method run, so concurrent
steps against one instance — `forEach` iterations, for example — queue on it.
Under the 1 second start a waiter slept through a release that came milliseconds
later. Under the 8 second cap the tail of a queue slept for seconds after each
release, so a 13-wide `forEach` of 0.2 s methods took 14 s instead of about 3 s
(swamp-club#2870). The cap keeps every waiter within a quarter second of the
holder letting go. The auto-definition create lock (`createAutoDefinitionLock`
in `direct_execution.ts`) starts at 25 ms for the same reason, so forEach
iterations that race to create one direct-type definition do not stall; it keeps
the default cap.

**Contention logging.** A lock taken after one or more retries logs the retry
count and total wait at info level:

```
INF datastore·lock Acquired lock "/abs/path/to/datastore/.datastore.lock" after 3 retries (4521ms)
```

The path is the absolute `lockPath` (`file_lock.ts`), built with `@std/path`
`join`, so it uses the platform separator: timeout errors and log lines name a
valid Windows path.

**Slow-lock advice.** An acquisition that waits longer than 5 seconds
(`SLOW_LOCK_THRESHOLD_MS`) may log one warning, chosen by `slowLockAdvice`
(`slow_lock_advice.ts`) from the lock's scope. Each caller of the sync
coordinator passes that scope as `slowLockScope`:

- **Per-behavior lock.** The key already holds the behavior type and id, so a
  namespace cannot help. The warning names the cause, concurrent runs (workflow
  steps, separate commands, serve) taking turns on one behavior instance's lock.
- **Global lock.** The warning suggests `swamp datastore namespace set` only
  when no namespace is set and another repo can reach the datastore
  (`isShareableDatastore`). Extension datastores always count as shareable.
  Filesystem datastores count as shareable unless they sit in the repo's own
  `.swamp` directory. With one repo on its own directory, the global lock
  stays silent.

A registration without `slowLockScope` logs no advice (swamp-club#2941).

**Progress lines.** Lock-wait and sync progress (`createLockProgressWriter`,
` system │ Waiting for …`) goes to stderr in log mode only, and `-q` silences
it. JSON mode has no console log output and a failing command's stderr must
stay one JSON document (see `design/surfaces/auth-gate.md`), so the writer
writes nothing there (swamp-club#3902).

### Lock Lifecycle

The sync coordinator (`datastore_sync_coordinator.ts`), a global singleton,
manages the lock lifecycle:

- `registerDatastoreSync({ service?, lock?, label?, syncTimeoutMs?,
  metadataOnly?, namespace?, slowLockScope? })`: take the lock, pull if S3.
- `flushDatastoreSync()`: push if S3, release the lock.

Per-behavior commands (`behavior run`) take only per-behavior locks, via
`acquireModelLocks`. They do not take the global lock, but `inspect()` it to
wait out any running structural command. That `inspect()` must target the
same namespaced global-lock key the structural command takes
(`datastoreGlobalLockOptions`). Otherwise, in namespaced mode, it would check a
different lock and the drain would silently do nothing. If it sees a stale
global lock, `acquireModelLocks` calls `forceRelease(expectedNonce)` to clear
it. Without that, the post-acquire TOCTOU re-check would find the same stale
lock on every pass and recurse forever.

A read or list run (`kind: "read"` or `"list"`, declared or inferred from the
method name) takes no lock while it runs, so a read never waits behind a
writer of the same behavior (swamp-club#1992). It still writes: an output
record, its method-summary report, and often a resource, as a `get` that
refreshes its resource does. `methodRunLockMode`
(`src/libswamp/models/method_run_lock_mode.ts`) picks how the CLI's
`behavior run` and both serve method-run handlers lock it (swamp-club#3934):

- On a filesystem or v3 datastore it takes no lock: a filesystem datastore has
  no push, and a v3 root commits through its commit log whatever the locks.
- In team mode, a checkout writing through serve or serve itself on its v3
  datastore, a v3 read or list run locks for the run (swamp-club#4578). Other
  members hold the behavior's lease there, so a lockless save would be refused
  under one as `lease-lost`, or take a version a holder allocated and has not
  committed. A read then waits behind a writer, as in a workflow step, which
  always locked; the lock's catch-up replaces the run's own, so it sends no
  more requests. Offline it takes the checkout's local lock and needs no lease.
  Serve locks its own reads whether or not it claimed the datastore: members
  write through an unclaimed serve too, and nothing tells a team's serve from a
  solo one.
  Nor does it on a v2 extension datastore whose provider builds no sync
  service, which has nothing to pull or publish through.
- On a v2 extension datastore the model lock is the only path that pulls before
  a run and publishes what it wrote, and each clone numbers data versions from
  its own cache. So the run pulls the behavior without the lock first
  (`pullModelsUnlocked`), runs unlocked, and then tries to take the lock only to
  publish (`acquirePublishLocksOrDefer`). The pull never waits and never fails
  the run: while a structural command holds the global lock, while a run on this
  host holds the behavior's lock (it writes into the same cache, and a pull
  would overwrite its unpublished files with the datastore's older copies), or
  when the pull fails (an unreachable remote), the run uses this host's cache,
  and the publish check still refuses a version another clone wrote. A holder on
  another host does not share the cache, so the pull goes ahead. A global lock
  past its TTL is force-released, as a waiting run does, so a crashed structural
  command does not hold reads off.
- The publish never waits on a writer. `acquireModelLocks` with `failIfBusy`
  gives up at once while the global lock is held, and after
  `READ_PUBLISH_LOCK_WAIT_MS` (two seconds, one retry) while another run
  holds the per-model lock. Then the run records the versions it wrote
  beside the cache (`<cache>.pending-publish/`, one file per run, which no
  push walks), logs that the next run to lock the behavior on this host
  publishes them, and succeeds. A nested run whose parent holds the lock
  defers the same way, and the parent's push publishes its data.
- With the lock, the publish pulls the behavior, as a mutating run's lock does.
  The pull replaces with the datastore's copy every version another clone wrote
  under the same number while the run was unlocked, so a version whose local
  data id is no longer the one the run wrote was another clone's: it is not
  pushed, and the rest are. On a lazy cache its content is read back from the
  datastore over this host's copy, never removed: the run's write left it
  marked, and a push deletes the remote copy of a marked file missing here. If
  it cannot be read back, nothing is pushed, and the run's own such versions are
  recorded beside the deferred ones, so the next lock finds them replaced again
  and reads their content back before it pushes; a pull alone would not, since
  their metadata is already current. The push then throws
  `DataVersionConflictError` (`datastore_data_version_conflict`), which says
  this host now holds the datastore's copy. Because the cache holds what the
  datastore holds for the behavior under its lock, a push that walks a marked
  directory deletes and rolls back none of another clone's versions, whether or
  not the sync service can clear its marks. The conflict does not fail the run:
  the method's work is done and its other versions were published, unless
  publishing them failed too, which the conflict then carries and which decides
  the run as it would without the conflict. Every run writes a version of each
  built-in method-summary report, so failing would fail any read that overlaps
  another clone's run of the same behavior. The CLI logs it at warn and exits
  with the method's own status; serve, which has answered its client before it
  publishes, logs it at warn too.
- The CLI logs the publish and its locks under the `datastore.lock` category,
  not the run's own: without `--log` the run's category reaches only the run log
  file, and the publish runs after the method has finished writing it. In JSON
  mode, where no log reaches the console, a read or list run's result waits for
  its publish and lists what it left on this host in `unpublishedVersions`
  (`dataName`, `version`, and `reason`: `conflict`, `unauthorized`, or
  `deferred` while another run holds the lock); the field is absent when nothing
  was left.
- A refusal of the credentials (HTTP 401 or 403, an access-denied code, read by
  `isDatastoreAuthorizationError`), whether taking the publish lock, pulling
  under it or pushing, does not fail a read or list run either: read-only
  credentials never stopped a read before reads published. The CLI warns that
  the data stays on this host only, and records nothing for a later lock, which
  the same credentials would be refused again. Any other failure, such as an
  unreachable datastore, still fails the run, and a mutating run whose
  credentials are refused fails as before.
- Every push made under a behavior's lock with a repository context also
  publishes the versions earlier runs deferred for it, with the same
  data-id check, and removes their records once the datastore confirms
  them; a failed push keeps them. A lock push records its own versions in
  the same place before its first attempt and removes that record once they
  are confirmed, so a push that fails or dies leaves them for the next lock
  (see "Sync Timeout"). `swamp datastore sync` publishes every record under
  its behavior's lock before it takes the global lock, and refuses to run
  while any is left. A deferred version another clone also
  wrote is dropped with a warning, and one the datastore does not confirm
  keeps its record for the next lock: neither fails the current run, whose
  own versions alone decide its outcome. A run's own version whose metadata
  cannot be read fails the publish rather than being left out. A version no
  longer on this host is dropped, and a record naming another behavior's
  versions too waits for a lock that holds them all.
- A run that wrote no data version takes no publish lock. When the CLI publish
  fails other than by a conflict, a refusal of the credentials or a busy lock
  (an unreachable remote), a run that succeeded fails with that error, or with
  `datastore_publish_failed` for an untyped one; a run that failed keeps its own
  error and logs that its data was not published.

Until it is published, a read run's data sits in the cache like any other
unpublished write. Another run's push from this host uploads it without the
check above: the S3 and GCS extensions push every marked path whatever the
push's model scope, and a full walk uploads any cache file the remote lacks
or holds differently, marked or not. A deferral lengthens that window, and
defers exactly when another clone is writing the behavior. Closing it needs
the extensions to make every remote write conditional on the copy this host
last synced; that work is tracked separately.

Workflow commands (`workflow run`, `workflow resume`) and serve-hosted workflow
runs do not lock up front. A `StepLockHook` callback injected into the
workflow engine takes per-behavior locks per step. Each method step takes its
lock before running and releases it in a finally block afterwards. This avoids
deadlock when a method starts a subprocess `swamp behavior run` on a
behavior the parent workflow would otherwise hold.

A run that lent its locks to a shell command or a dispatch takes them back
when that hop ends, before it writes: it re-keys each lock and waits for a
structural command still working under the old nonce (see "Hand-offs and
re-keying" under "Parent-Process Lock Awareness"). This is the one place a
lock holder waits on the global lock while holding a per-behavior lock.

Parallel steps on different behaviors lock independently. Parallel steps on the
same behavior serialize at the lock, which is correct since concurrent writes to
one behavior are unsafe. The coordinator gives each acquisition a unique key
(with a random ID suffix), so parallel steps on the same behavior do not
overwrite each other's entries.

Because per-behavior lock keys are namespace-scoped, `waitForPerModelLocks` uses
`stripNamespacePrefix` to match locks in the repo's namespace. The walk starts
at the datastore root and sees other namespaces' locks, but the prefix check
filters them out, so only this namespace's per-behavior locks are drained.

#### Symmetric Drain (structural commands)

Structural commands (`requireInitializedRepo`) take the global lock with a
**symmetric drain**: `waitForPerModelLocks` runs once before and once after
acquiring it.

1. **First drain (pre-acquire).** Wait for per-behavior locks visible at command
   start to be released. A writer past its own TOCTOU recheck (in
   `acquireModelLocks`) is committed to writing and must be allowed to finish.
2. **Acquire global lock.** From here, any writer that runs `inspect()` on the
   global lock sees it held and backs off.
3. **Second drain (post-acquire).** Wait for per-behavior locks that slipped
   past the first drain: writers that inspected the global lock between the
   first drain and the acquire, saw it free, and took a per-behavior lock.

The second drain closes the TOCTOU window on the other side. Without it, a
writer can:

1. Inspect global → not held (deleter has not yet acquired)
2. Take per-behavior lock
3. Pass its TOCTOU recheck → not held (deleter still has not acquired)
4. Begin writing a new version directory

…while the deleter finishes its first drain, takes the global lock, and runs
`Deno.remove(dataNameDir, { recursive: true })`. The recursive remove races the
writer's new version subdirectory and fails with ENOTEMPTY (Linux:
`os error 39`, macOS: `os error 66`), as in swamp-club#234.

The second drain also records, in the global lock's file, the nonces of the
locks it skips, and ends only on a scan that confirms the recorded list, so a
holder that takes one of them back waits for this command ("Hand-offs and
re-keying").

The second drain sees the writer's per-behavior lock and waits until the writer
commits or releases on its own recheck before structural work starts. The
writer's recheck runs right after it takes the per-behavior lock, before any
data I/O, so no window remains for it to write unseen by the second drain.

> **Maintainer note.** Both drain calls are required. The two sites cite each
> other (`src/cli/repo_context.ts:requireInitializedRepo` ↔ this section) so
> anyone removing one wait sees the contract first. If
> you change this lifecycle, update both.

Caveat: `waitForPerModelLocks` scans only the local filesystem. Custom (S3,
distributed) datastores rely on their own `DistributedLock` semantics instead.

#### Parent-Process Lock Awareness

A workflow shell step can run a nested `swamp` command (e.g.
`swamp extension push`) while the step's own per-behavior lock is held. If the
child's drain waited on that lock it would deadlock: the parent waits on the
child, the child on the parent's lock.

Skipping is the structural drain's alone. A child's own per-behavior acquire
never skips a lock; see "Per-behavior acquires in a child" below.

Every swamp hands three variables to the swamps it starts, through
`LockHolderMarker` in `src/domain/datastore/lock_holder_marker.ts`. It never
clears the first two from its own env:

- `SWAMP_LOCK_ANCESTOR_PIDS`, published once at startup (`runInvocation`):
  the comma-separated pids of every swamp above it, followed by its own (at
  most 64, the newest kept). If no chain was inherited, it is seeded from an
  inherited `SWAMP_LOCK_HOLDER_PID`.
- `SWAMP_LOCK_HOLDER_PID`, which older binaries read alone: the swamp's own
  pid from the first time it takes a per-behavior lock (`acquireModelLocks`).
  Until then it keeps the value it inherited, so through a swamp that takes
  no locks (e.g. a read-only `behavior run`) it still names the real lock
  holder.
- `SWAMP_LOCK_HOLDER_TOKENS`, set per spawn and never written to a swamp's
  own process env (a dispatch runner is started with one, below):
  comma-separated `<pid>:<nonce>+<nonce>` entries naming the per-behavior locks
  held for the run that started the child. A nonce is the one each lock file
  already records, and a listed nonce is what the child skips on. The pid
  says which swamp above the child an entry speaks for; a lock handed over a
  worker dispatch or a `--server` request (below) is listed under the pid
  that handed it on, which need not be its holder. The shell behavior
  adds `LockHolderMarker.childLockEnv()` to the child's env: the inherited
  entries plus one for its own pid. That entry lists the locks held by the
  `runHolding` scope (an `AsyncLocalStorage` scope) the spawn runs in, and is
  empty when that run holds none. Each locked execution runs in its scope: a
  workflow step's method (`execution_service.ts`, from `StepLockHook`'s
  `heldLockIds`; a hook that leaves them out runs the step outside any scope,
  so its children fall back to the pid match rather than wait on the step's
  own lock), and a CLI or `swamp serve` method run
  (`runUnderModelLocks`, `src/cli/repo_context.ts`). Scopes nest, so
  `runModel()` and other in-process nesting carry the outer run's locks. A
  scope also records the behaviors its locks hold (`runHolding`'s third
  argument, read by `holdsModel`): a `runModel()` nested run takes its
  target's lock through the run's step lock hook and runs in a scope of its
  own, unless a scope above it already holds the target, and pushes the
  target's writes under that lock before the caller resumes.
  `integration/model_lock_scope_rules_test.ts` pins the model-run sites.

A run requested through `--server` crosses no process boundary to inherit
through. When a step runs `swamp behavior run --server` (or
`workflow run` / `workflow resume`), the requested run starts in a request
handler, outside the step's scope, so on its own it would tell its children
only about its own locks and they would wait on the step's (swamp-club#2982).
Instead the client sends the list it would hand a child
(`forwardedLockTokens()`) as `lockHolderTokens` in the `workflow.run`,
`model.method.run` and `workflow.resume` payloads (`src/cli/remote_run.ts`),
and serve runs each of those requests inside `runAdoptingForwardedLocks` at
its dispatch site in `src/serve/connection.ts`, under which the run's and its
steps' own scopes nest.

`LockHolderMarker.runAdopting` adopts every well-formed nonce in the list,
whichever pid its entry names (swamp-club#3096). The step holding the lock may
be a step of this serve, of a local `swamp workflow run` between serve and
the client, or of a swamp on another host sharing the datastore, so serve has
no way to check that the client holds what it names. With no usable nonce the
request runs as before. A list longer than `MAX_FORWARDED_LOCK_TOKENS_LENGTH`
(16,384 characters, also the schema's limit) is not sent, and that request
runs as before. Older clients send nothing and older servers drop the field.

That makes a lock nonce a bearer capability for as long as its lock is held:
whoever knows it can have a nested structural swamp skip that lock.

- A nonce is readable in its lock file, by anyone who can read the datastore,
  and in the env of every shell step command below the lock.
- A client cannot tell a loopback from a remote server, so the pids and
  nonces above it reach any server it runs against, and a dispatch carries
  them to the worker it lands on.
- Serve adopts a list from any client it lets request a run. It does not ask
  who the client is beyond that. A serve started with `--auth-mode none`
  authenticates nobody, so there anyone who can reach the port and knows a
  live nonce can have a nested structural swamp under a run they request skip
  that lock, and work on the datastore while the lock's run is still writing.
- A nonce stops working when its lock is released, since every acquisition
  writes a new one, and when the hop it was lent to ends, since the holder
  then re-keys the lock (see "Hand-offs and re-keying" below).

A detached request (`swamp workflow run --server --detach`, swamp-club#1090)
sends no list. Forwarding says the requested run stays under the step that holds
the locks, and a detached run outlives that step: with the list, a nested swamp
under it could skip a lock its step is still writing under. Without it the
detached run waits on that lock like any other run, until the step that
requested it ends. A step that detaches a run needing the step's own behavior
and then keeps working makes that run wait, and it fails with a lock timeout if
the step outlasts the wait; nothing is attached to see that except the run's
record.

Locally this gives a client no more than it has, since a shell method's
explicit env already overrides `SWAMP_LOCK_HOLDER_TOKENS` for its child. What
it adds is serve doing so on a client's behalf, which is accepted in exchange
for the cases ancestry cannot connect.

A process that adopts must name the locks of every step it runs inside the
adopted scope: a step whose hook leaves out `heldLockIds` would run in the
adopted scope rather than outside any, and its nested swamp would wait on the
step's own lock. Serve is the only adopter
(`integration/model_lock_scope_rules_test.ts`) and takes every step lock
through `createStepLockHook`, which names them
(`integration/serve_deps_rules_test.ts`, `src/serve/deps_test.ts`).

Before publishing, the marker captures what the process inherited.
`waitForPerModelLocks` skips a lock file whose `nonce` is listed in
`SWAMP_LOCK_HOLDER_TOKENS`, whatever its `pid` and `hostname`
(swamp-club#3096): a nonce is written only to its lock file and to the
hand-down, and a lock that is released and taken again, or re-keyed when the
hop it was lent to ends, gets a new one, so a listed nonce names a lock as it
was lent to this run. That is the only rule
that holds across a worker dispatch or a `--server` request, where the holder
is not above the child and may be on another host.

A lock whose nonce is not listed falls back to process ancestry. It is an
ancestor's when its `pid` is one of the inherited ancestors and its `hostname`
is this host. If that ancestor has an entry in `SWAMP_LOCK_HOLDER_TOKENS`, the
lock is held for another of its runs and is waited on. If it has none (it
started the child outside any scope, e.g. an extension using `Deno.Command`,
or is an older swamp), or the lock file has no nonce, the lock is skipped on
the pid alone, as before. A process on another host sharing the datastore
(e.g. over NFS) can carry the same pid, so its lock is waited on. A lock file
with no `hostname` is matched on pid alone. The hostname is read when the
drain runs. If the host is renamed after an ancestor took its lock (macOS can
rename on a network change), a lock matched on the pid no longer matches and
the child waits on it until `SWAMP_LOCK_TIMEOUT_MS`; a listed nonce is
unaffected. The drain never skips its own pid on the fallback, so a structural
command still waits on in-flight writes by other runs in its own process.

The skip is what avoids the deadlock: the run that started the child holds
its lock until the child exits. The nonce list narrows it from the process to
the run (swamp-club#2955). A nested swamp under one `swamp serve` run, or
under one of several parallel workflow steps, waits on the locks the same
process holds for its other runs instead of racing their in-flight writes.
When that wait times out, the `LockTimeoutError` names the locks held for an
ancestor's other runs and says why.

A step dispatched to a remote worker runs while the orchestrator holds its
lock, and a worker is not a descendant of the orchestrator, so ancestry alone
would leave a nested structural swamp on the worker waiting on its own step's
lock (swamp-club#2983). The dispatch carries the lock holder instead. When the
orchestrator builds the request for a remote step
(`method_execution_service.ts`), `LockHolderMarker.remoteLockHolder()` returns
the orchestrator's pid, its hostname and the nonces of every lock held for the
run: those of the `runHolding` scope the dispatch is made from, which includes
any a `--server` request adopted, and those the orchestrator itself inherited
(swamp-club#3096). A swamp started from a shell step therefore hands on what
it inherited with every dispatch it makes for as long as it runs, which is
what its own drain already assumes: the run that started it holds those locks
until it exits. Nothing is sent when there are none. It travels as the
optional `lockHolder` field of `DispatchParams`, which carries at most 256
nonces (`MAX_REMOTE_LOCK_IDS`). A worker refuses a dispatch naming more, so
for a longer list the orchestrator sends no holder and logs a warning; a
nested structural swamp under that step waits, as it did before the hand-off.

The worker passes the field to `withRemoteLockHolder` when it builds the
dispatch runner's env (`buildRunnerEnvironment`,
`src/worker/dispatch_handler.ts`). The nonces go into the runner's
`SWAMP_LOCK_HOLDER_TOKENS` under the orchestrator's pid, on any host. If the
hostname is the worker's own, the pid also goes at the front of the runner's
`SWAMP_LOCK_ANCESTOR_PIDS`, which is what an older swamp under the runner
matches on; a pid from another host means nothing there and is left out. The
runner and the shell behavior then hand both down as they would an inherited
chain. The pid is never added without its tokens entry, so the nested swamp
skips the locks held for the dispatched step's run and waits on every other
lock the orchestrator holds. The field arrives over the network: the dispatch
schema bounds it and `withRemoteLockHolder` checks the pid and nonces again,
dropping anything malformed. If the orchestrator releases the step's lock
while the runner's child is still running, the nonce matches no lock file and
nothing is skipped.

##### Per-behavior acquires in a child

A child that asks for the lock of a behavior held by the run that started it
would wait on a holder that is usually waiting on it (swamp-club#5001). It does
not run under that lock: its writes would be outside the parent's hold, and in
team and custom datastores outside the lease that fences and publishes them. It
fails at once instead. `acquireModelLocks` inspects each requested behavior's
lock before any wait, so that a structural command draining on the parent's lock
does not hold the child at the global lock, and throws
`LockHeldByParentRunError` (`lock_held_by_parent_run`, exit 1) when the lock is
live and its nonce is one the child was told a run waits under.
Like `LockWaitCycleError` it is not a `LockTimeoutError`, since a retry inside
that run meets the same lock.

The refusal asks one question: is the run that holds the lock waiting for this
process? `SWAMP_LOCK_AWAITED_NONCES` answers it. It lists, as
`<nonce>+<nonce>` and at most 256 of them, the locks whose run waits for the
process that carries it. A child is refused exactly when the lock's nonce is on
its list (`LockHolderMarker.awaitedLockIds`). Neither of the other two sources
answers the question. `lockRelation()` returning `ancestor` on the pid also
matches a lock a parallel step, another serve run or a parallel `runModel`
target holds. `SWAMP_LOCK_HOLDER_TOKENS` says the lock is held for the run above
the child, but reaches children nobody waits for, since it is inherited like any
variable.

The variable is set per spawn, by the starts that wait for their child:

- `Deno.Command`'s `output()` and `outputSync()`. `cli_main.ts` replaces
  `Deno.Command` with a subclass (`awaitedCommand`,
  `src/infrastructure/process/awaited_command.ts`) that adds the nonces of the
  scope the call is made in, so parallel runs never name each other's locks. The
  caller's own env wins and `clearEnv` is left alone. Tests run `runCli` in
  process, so only the entry point replaces it;
  `integration/model_lock_scope_rules_test.ts` pins that.
- A shell step, through its hand-off.
- A dispatched step, through `withRemoteLockHolder`, on any host.

`spawn()` adds nothing: it says nothing about waiting, and a fire-and-forget
child that is refused loses its work with nobody seeing the error. Every swamp
captures the variable and removes it from its own env at startup (`publish`), so
its `spawn()` children do not inherit it, and a method that copies
`Deno.env.toObject()` into a child's env copies no stale value over the one the
child is given. The structural drain does not read it,
so what a raw child's `swamp data gc` skips is unchanged.

A lock re-keyed since the hop began is not on the list, so a child left over
from an ended hop waits. A lock past its TTL, or whose process on this host is
gone, is left to the acquire to reclaim. A read run's publish lock
(`failIfBusy`) is not checked; it defers as it does for any holder. A swamp that
inherited no awaited nonces does no extra read.

What it does not cover, and still waits to `SWAMP_LOCK_TIMEOUT_MS`:

- A `spawn()` child the method then awaits. When it starts it cannot be told
  from one nobody waits for.
- A child started through `node:child_process`, with `clearEnv`, or under an
  older swamp.
- Custom datastores that take the provider's own locks, which lend no nonces,
  and checkouts that write through serve, which does not say who holds a lock. A
  v3 bucket datastore locks behaviors under a local root, so it refuses.
- A run requested through `--server`. A launch detached under the adopted scope
  can outlive the step that asked, so the adopted nonces are no proof that the
  step waits for it. They do reach the awaited children of that run's steps,
  which are refused until the hop ends and the lock is re-keyed.

A timeout whose holder is a process above the child says so. Refused though
nobody waits: a child whose `output()` promise the method drops, and what an
awaited child leaves running, until the run's lock is released or re-keyed. A
dispatched step's list comes from `DispatchParams.lockHolder`: it also names
tokens the orchestrator only inherited, and leaves out nonces it was only told
are awaited, so a grandchild on the worker that needs those waits.

More processes now see a nonce: every `output()` child of a method holding a
lock, `git` or `aws` included. It is the bearer capability described above, and
a tool that logs its env exposes it for as long as the lock is held. A wrong
match only fails a command; it never lets one run under another's lock.

Swamp 20261201.223039 instead wrote a `heldForProcess` mark into the lock of a
`swamp behavior run` and refused every child of that process. A newer child
ignores the mark, and an older child of a newer parent finds none and waits.

##### Hand-offs and re-keying

The skip assumes the holder waits on the nested swamp and writes nothing
until it exits. That stops being true the moment the hop the lock was lent to
ends with something still running under it: a shell command that returns
after leaving a swamp in the background or killing the `--server` client it
started, a dispatch that is cancelled before the worker has killed its
runner, a worker that is lost and whose step is dispatched again
(swamp-club#3111). The holder cannot confirm that what it started is dead. A
worker kills only the runner process, a partitioned worker confirms nothing,
and a run requested over `--server` is meant to outlive a dropped socket so
its client can reattach. So the holder acts on its own lock instead.

A **hand-off** is the period a run lends its locks to one hop. The shell
behavior begins one for its command (`LockHolderMarker.beginChildHandOff`) and
the dispatcher one for each dispatch attempt (`beginLockHandOff` on
`RemoteStepRequest`, bound to the run's scope by `MethodExecutionService`).
The hop is given the lock list through the hand-off and no other way
(`integration/model_lock_scope_rules_test.ts` pins the sites). Whoever begins
a hand-off awaits its end when the hop returns, however it returns, and
before the run writes anything.

Ending a hand-off **reclaims** the locks (`reclaimModelLocks`,
`src/cli/repo_context.ts`), in two steps:

1. **Re-key.** `FileLock.rekey()` replaces each lock file with one carrying a
   fresh nonce. A swamp left over from the hop still lists the retired nonce,
   which now matches no lock file, so its next drain waits on the lock like
   any other. A retry after a lost worker is a new hand-off and carries the
   new nonce.
2. **Wait out a structural command already at work.** One that skipped the
   lock before the re-key is past its drain and cannot be stopped by it. The
   drain a structural command runs under the global lock therefore records
   the nonces it skips in that lock's file (`LockInfo.skipping`, written by
   `FileLock.publishSkipping`). After re-keying, the holder reads the global
   lock; while it is live and its list names a retired nonce the holder
   waits, re-reading the list on every poll, up to `SWAMP_LOCK_TIMEOUT_MS`.
   A global lock whose process on this host has died is not waited on: a
   shell step's timeout kills its command's whole process tree, and the
   lock file a nested structural command leaves behind lasts until its ttl.
   At the timeout it throws `LockTimeoutError` and the run fails without
   writing.

A hop the cancel stopped does not wait in the reclaim (swamp-club#3157). The
shell behavior, when its command was killed by the cancel, and the dispatcher,
when its attempt failed, end the hand-off with the run's abort signal. The locks
are re-keyed as always, and if a structural command is still working once the
signal has aborted, the reclaim rejects with an `AbortError` instead of polling
on to the timeout. The step then writes nothing to the behavior and stays
cancelled: the shell behavior throws before its writes, and a cancelled dispatch
logs the failed reclaim and keeps its cancellation. A hop that finished before
the cancel has a result to write, so its hand-off ends with no signal and waits
in full. A cancelled run with no structural command at work reclaims as usual,
and a global lock file caught mid-write is read again rather than taken for a
command at work. The signal reaches only the reclaim of the scope the hand-off
was begun in. A scope around it is another run's, which may not be cancelled and
may still write, so its reclaim waits in full.

Two orderings make this sound. The drain publishes its list and then scans
again, ending only on a scan that matches what is already published; the
holder re-keys and then reads the list. Whichever comes second sees the
other. And a drain that finds a lock it had listed re-keyed takes the nonce
out of the list before it waits on that lock, so the drain and the holder
never wait on each other. A drain that skips nothing publishes nothing and
scans once, as before.

Scopes count their live hand-offs, including those begun in scopes nested
under them, and a scope reclaims only the locks its own run took, and only
when its count returns to zero. A lock is therefore never re-keyed under a
sibling hop that still skips it. A hand-off that begins while a reclaim is in
progress waits for it, so no hop is given a nonce about to be retired, and
fails if that reclaim failed. Nonces a process only passes on (inherited from
its parent, adopted from a `--server` client, sent on with a dispatch) are
never re-keyed by it: it does not hold those locks. Their holder re-keys them
when its own hop ends, and until then it is not writing.

Every rewrite of a held lock file, the heartbeat included, replaces it
through a temp file and a rename. A reader that catches a lock file partly
written takes the lock for absent, and the holder's one read of the global
lock must not land in such a window. `release()` waits for a rewrite already
under way, so a replace can never land on a lock another process took in
between. A reader that does catch a lock file mid-write, from an older swamp
or after the Windows fallback to an in-place rewrite, counts it as held
(swamp-club#3148); the holder's reclaim then reads the global lock again
rather than proceed.

Known limits of the run-level match:

- Two parallel steps or runs that each start a nested structural command
  (e.g. `swamp data gc`) wait on each other: each holds its step lock until
  its child exits. One of them fails within a few seconds instead of both
  failing at `SWAMP_LOCK_TIMEOUT_MS`; see "Drain-Wait Markers" below. Still
  run such commands one at a time or in a step of their own.
- Re-keying covers the locks a run took and lent through a hand-off. What it
  does not cover:
  - A dispatched runner's writes are carried out by the orchestrator, under
    the step's lock, while the dispatch is still live. A swamp that the
    runner's own shell command left in the background keeps skipping that
    lock until the dispatch ends, because the runner holds no lock to re-key
    when its command returns.
  - A lock skipped on the pid alone has no nonce list to fall out of: a step
    whose hook names no locks, a child an extension started with
    `Deno.Command`, an older parent.
  - An older nested swamp publishes no `skipping` list, so a holder cannot
    see it working and does not wait for it. An older holder never re-keys.
  - A structural command that outlasts `SWAMP_LOCK_TIMEOUT_MS` fails the run
    that waits on it, and delays a cancel by up to that long.
- A lock held for another run of a swamp that is not above the child (the
  orchestrator of a worker on another host, the caller of a `--server` run)
  is waited on like any unrelated lock. When that wait times out the error
  does not say whose lock it is; only locks of same-host ancestors are named.
- A run whose lineage holds more than 256 locks hands none of them to a
  worker (see above).
- A child left running in the background after its ancestors exit can skip a
  lock taken by an unrelated process that reused an ancestor's pid on this
  host, when that ancestor named no locks. A listed nonce cannot be reused.

Keeping either value for the rest of the process's life is equivalent to
keeping it while holding locks, because a lock file carrying a pid exists only
while that process holds it. Setting the holder on acquire and clearing it on
flush is
not safe: per-step workflow locks and concurrent `swamp serve` runs hold locks
side by side in one process, and the first flush would clear the marker while
the others still held theirs (swamp-club#2659). The ancestor chain keeps a
nested swamp working when a swamp between it and the lock holder takes no
locks itself, such as a read-only `behavior run`.

With mixed versions, a child still skips the locks of the nearest swamp above
it that holds locks, as before this change:

- An older child reads only `SWAMP_LOCK_HOLDER_PID`, which names that swamp.
  It does not skip lock holders further up.
- A newer child under an older parent falls back to `SWAMP_LOCK_HOLDER_PID`.
- An older swamp in the middle sets the holder only while it holds locks. If
  it starts the child from a shell step, its allowlist predates
  `SWAMP_LOCK_ANCESTOR_PIDS`, so the chain is dropped and the child skips
  only the holder. If the child inherits the env directly (an extension using
  `Deno.Command`), the chain survives and the child skips every ancestor.
- An older child ignores `SWAMP_LOCK_HOLDER_TOKENS` and skips by pid. An
  older swamp in the middle strips it from a shell step's env, so the child
  matches every ancestor on the pid alone. Neither waits on a lock it skipped
  before.

- Re-keying (swamp-club#3111) needs both ends. A holder that predates it
  keeps its nonce for the whole hold, and a nested swamp of any version skips
  it as before. A structural command that predates it lists nothing in the
  global lock, so a newer holder re-keys and proceeds without waiting. Readers
  that predate `skipping` ignore the field. No case waits where it did not
  before.
- A worker that predates `lockHolder` ignores the field, and an orchestrator
  that predates it never sends it. A nested swamp on that worker waits on its
  step's lock, as before.
- The nonce-only skip (swamp-club#3096) takes effect only when the nested
  swamp itself has it. An older nested swamp still requires the lock's pid to
  be an ancestor's on its host, so it waits on a lock handed over from
  another host or from a swamp that is not above it, as before. An older
  worker applies a `lockHolder` only from its own host, and attributes any
  inherited nonces in it to the orchestrator's pid, which match nothing. An
  older serve adopts only the nonces it holds itself. No case waits where it
  did not before.

A SIGINT handler makes a best effort to release locks on Ctrl-C. If the process
crashes without releasing, the lock expires after the TTL (30 seconds by
default).

#### Drain-Wait Markers

Nested structural commands can wait on each other with no way out. Each skips
the lock its own run holds and waits on the other run's lock, and each run
keeps its lock until its nested command exits. The same happens between two
separate top-level runs. Left alone, both fail at `SWAMP_LOCK_TIMEOUT_MS`.

A drain that has to wait therefore says so (swamp-club#2981). While
`waitForPerModelLocks` waits, it keeps a **drain wait** on disk: a small JSON
marker at `{namespace}/drain-waits/{id}.json` under the datastore root
(`DrainWaitStore`, `src/infrastructure/persistence/drain_wait_store.ts`). The
directory is outside `data/`, so the lock scan never sees it. The marker
(`DrainWait`, `src/domain/datastore/drain_wait.ts`) lists, by lock-file nonce:

- `skipping`: the live locks the drain skips because they are named in
  `SWAMP_LOCK_HOLDER_TOKENS`, whichever process holds them, which are held
  until this drain's process exits. A lock skipped on the pid alone is left
  out: it may be held for another run and released first, so it proves no
  cycle;
- `waitingOn`: the live locks it waits on.

It also carries the drain's pid, hostname, start time, last refresh and a
10-second ttl. The drain rewrites it on every poll and removes it when the
wait ends, however it ends. A drain that skips no lock, or waits on none with
a nonce, cannot be part of a cycle and publishes nothing, so a structural
command run on its own does no marker I/O.

Two drains are **mutually waiting** when each waits on a lock the other
skips. On every poll a drain reads the other markers and asks
`drainToYieldTo`:

- Unexpired waits are ordered by start time, then id, and taken in order. A
  drain **yields** when it is mutually waiting with an earlier drain that is
  not itself yielding. Every drain that sees the same markers reaches the same
  answer, so of a group that all wait on each other exactly one keeps
  waiting.
- A drain that skips every lock the other skips, because it runs deeper inside
  the same run, is not waited on by the other and is never failed for it.
- A drain yields only after it has seen the same opponent on two polls in a
  row with the opponent's marker refreshed in between. A marker can be a poll
  old, and a killed drain never refreshes, so neither can fail a drain that
  was about to proceed.

The yielding drain throws `LockWaitCycleError` (`distributed_lock.ts`), a
`UserError` with code `lock_wait_cycle`. It is not a `LockTimeoutError`: it
exits 1, not 75, and `swamp serve` does not mark it retryable. Retrying while
the run that started the command still holds its lock meets the same wait and
yields again. The error names the other process and the locks waited on.

The drain that stays keeps waiting, and proceeds when the yielding command's
run ends and releases its lock. Limits:

- If the yielding command's step ignores the failure and keeps running, its
  lock stays held and the other drain still times out.
- A drain running an older swamp publishes no marker, so a cycle that includes
  one ends at the timeout, as before.
- A drain whose ancestors handed down no lock list (a step lock hook that
  names no locks, a spawn outside any scope) skips on the pid alone, lists
  nothing in `skipping` and publishes no marker.
- A scan that takes close to the 10-second ttl, on a very large datastore,
  lets markers expire between refreshes, so no cycle is confirmed.
- Custom datastore locks are not scanned by the drain and are not covered.
- Reading or writing a marker can fail (a read-only directory, a file held
  open on Windows). The failure is logged at debug and the drain waits as if
  markers did not exist.

Markers are read from a directory other processes write, so `parseDrainWait`
rejects anything malformed or oversized, a marker must be named after its own
id, and a listing reads at most 256 entries. A listing also deletes files that
are not live markers and have not been written for a full ttl, which clears
what a killed drain left behind.

### Lock Breakglass

Two CLI commands inspect and force-release stuck locks:

```bash
swamp datastore lock status            # Show who holds the lock
swamp datastore lock release --force   # Delete the global lock directly
swamp datastore lock release --force --behavior type/id
                                       # Release one behavior lock
```

`--model` is the alias of `--behavior` (swamp-club#3410).

`--force` is required. Release bypasses `acquire()`/`release()` and deletes the
lock directly, for when a crashed process left a lock that has not expired.

A run may still be working under a behavior lock that was force-released. On
S3 and GCS, each clone allocates the next data version from its own cache. The
run that takes the lock next can therefore write the same version, and the old
holder's push would overwrite it. `acquireModelLocks` reads each per-model lock
with `inspect()` just after taking it, and again before each push. If the lock
is then gone, being written, or names a different holder, hostname, pid or nonce
than it did when taken, the push is refused and the run fails with
`ModelLockLostError` (`model_lock_lost`), so nothing is pushed
(swamp-club#3373). The second reading is compared with the first, not with this
process's identity, because extension locks write their own holder formats
(some a pid of 0, some a random suffix). The nonce tells apart two holds by one
process, as in serve; every extension lock keeps its nonce for a whole hold. A
lock that read nothing when taken is not checked. The refused versions stay
marked dirty, so a later push (a workflow's end-of-run push, serve's sync, a
`datastore sync`) would upload them, over the other run's after a breakglass.
A refusal therefore discards them before it throws (swamp-club#3485): each is
deleted from the cache, which moves its name's latest marker back. Core cannot
unmark a dirty path, and the extensions push a marked file that is gone locally
as a remote delete, which after a breakglass would delete the other run's
version of the same number. So each removed file, and the latest marker, is put
back as the datastore holds it, read with `fetchContent` under one 10-second
budget; a file the datastore lacks stays removed, and the first failed read ends
the restore. The lost models are then pulled, best effort, so the cache holds
the datastore's copy. A run refused while its datastore is unreachable leaves
its data on no clone. A lock that cannot be read at push time, because
`inspect()` fails or the sync deadline passes while it runs, is treated as lost:
the attempt's versions are discarded the same way and the push fails with
`ModelLockLostError` naming the read's error, without the pull, since the
datastore is unreachable. A push with no versions to discard keeps the read's
own error. An attempt abandoned at the deadline stops after its
read returns, so it never stages or uploads over the discard. A breakglass followed by an outage before the restore
can still leave a removed file that a
push-only sync turns into a delete of the other run's copy; a sync that pulls
first does not. Once the restore matched the datastore, or when the sync service
has no `fetchContent` to restore with, the discard also drops
the marks the refused writes left with `clearDirty` (swamp-club#4091), so a
later push neither deletes the other run's versions under the marked data-name
directory nor uploads a stale `latest` marker; without `clearDirty` those marks
stay. A command whose own work succeeded fails with the
refusal (`runCommandInRootUnit`) rather than logging it as a push warning. A filesystem datastore has no
push: its runs fail the same way but keep their data (see "Lock Implementations"
above), and v3 fences its own writer. The check and the upload
are not atomic, and the other run can push after that pull and before the
command's end-of-run push: inside either window a write can still be lost. Phase 5's model leases, or create-only writes of version keys in the
datastore extensions, close it.

### Other maintenance commands

- `swamp datastore type search`: search the registry for datastore extension
  types (`src/cli/commands/datastore_type_search.ts`).
- `swamp datastore compact`: checkpoint the WAL and vacuum `_catalog.db`
  (`datastore_compact.ts`). Only that: `--server` and `--token` are refused
  without `--history`, and the command never routes to serve.
- `swamp datastore compact --history`: fold a v3 datastore's history now,
  directly or through serve (`compact_history.ts`). See "v3 history
  compaction", "When it runs".
- `swamp datastore claim --address <url>` and `swamp datastore release`: make
  serve a v3 datastore's owner, so direct writers refuse, and remove the
  claim (`datastore_claim.ts`, `datastore_release.ts`). See "Team mode:
  claiming a datastore".
- `swamp datastore config migrate`: copy definitions, vault configs, the
  extension lockfile and pulled extensions into the datastore `config/` tier and
  set `managedConfig: true` (`datastore_config_migrate.ts`). That flag alone
  activates managed config: whenever it is true, `resolveManagedConfigPaths`
  (`src/cli/repo_context.ts`) points the extension lockfile at the
  datastore-resolved config path. Pulled extension sources stay in the repo's
  `.swamp/config/pulled-extensions` until swamp-club#2612. For custom
  datastores (S3, GCS), `ensureManagedConfigBase` resolves the datastore config
  to derive the cache-relative config path and records it, with its
  provenance, in the module-level registry; see "Extension commands and the
  chicken-and-egg" below. Migrate pulls the `config/` tier before checking the
  migration sentinel, so a cache that predates another repo's migration sees
  it (swamp-club#2621). It pushes the migrated files at the root's checkpoint,
  then writes the sentinel and pushes it as the flush, so the datastore's
  sentinel means the migration is published; after either push fails, a
  re-run publishes it (swamp-club#3117).
- `swamp doctor datastores [--repair [-y]]`: health check with optional repair
  of catalog completeness, unmigrated root-level data, cache files the remote
  never received, and foreign namespace contamination (the last two via the
  optional `repairUnpushedFiles?()` and `repairNamespaceContamination?()` on
  `DatastoreSyncService`) (`src/cli/commands/doctor_datastores.ts`). The
  unpushed files stage (swamp-club#4112) runs just before contamination repair,
  whose wipe and re-pull of the namespace cache would destroy files the remote
  lacks. With `-y` it takes the datastore global lock (`datastoreGlobalLock`,
  with no repository context) and holds it through contamination repair, and
  no longer; a failed release warns, since the lock expires after its TTL, and
  an interrupt mid-stage likewise leaves the lock until then. Contamination
  repair checks before it changes anything, from a fresh exact dry run under
  that lock, which does not drain writers already running: a per-model run can
  still write to the cache after the check, as it could before. It refuses with
  `repair_refused` when anything is unpushed, already
  present, locally modified or unknown, or a push is pending; when that check
  fails; when the unpushed stage did not pass; and when the extension lacks the
  method. For `@swamp/s3-datastore` and `@swamp/gcs-datastore` that message names
  `UNPUSHED_REPAIR_MIN_EXTENSION_VERSION` and the `swamp extension update`
  command; any other extension is told it does not implement the method. A stale
  copy (`remoteMovedOn`) does not block, since wiping and re-pulling it is right.
  Nor does a copy a peer deleted (`peerDeleted`): older releases left many behind,
  so blocking would stall the repair. The stage's output names them and says the
  wipe removes them. A file still `unpushed` after a real repair is one the
  extension cannot index, which repeating the repair does not clear, so the output
  says to copy it out and remove it. A file a peer deleted before the extension kept
  its peer-deleted record cannot be told from a stranded one, so it reads as
  unpushed and uploading it restores it; the advisory and preview warn of this.
  The contamination stage's detection, delete and pull are bounded by the sync
  timeout, since they run under the lock. If the bounded re-pull fails, the stage
  still invalidates the workflow run indexes and catalog, because a re-run then
  finds nothing to repair. A failed dry run in a preview is reported, as with a cache
  that never pulled, the contamination preview still shows, and the command exits 1. Plain `doctor
  datastores` adds an advisory `unpushedFilesFinding` (never a failure) from a
  size-and-mtime dry run, costing one remote index read and cache walk, like the
  contamination check. On v3 it
  adds the `v3_content` check, and `--repair` restores a lost format marker
  (swamp-club#3617; "v3 opt-in" and "Format Marker"). With `--json` the v2
  repair prints one document keyed by stage (`unmigrated`, `unreadableVersions`,
  `catalog`, `duplicateLatest`, `unpushed`, `contamination`), each the stage's
  result object or null when it did not run, plus `warnings` when something about
  the run itself went wrong, such as a failed lock release, since the logger is
  silent under `--json`. `unpushed_skipped` tells a stage that was skipped from
  one that does not apply, which stays null. The stage renderers record into a
  `DatastoreRepairJsonReport` that the command prints once, also when a stage
  throws (swamp-club#4011). The
  completeness check walks the data dir every command reads
  (`resolvePath("data")`: the external path or the cache), not the repo's own
  `.swamp/data`, which holds only the catalog when the datastore lives
  elsewhere (swamp-club#3238). On a v2 filesystem datastore it also reports
  surplus: data names this namespace's catalog indexes, by rows or a rename
  forward, with no name directory on disk (`iterateDataNames`, then
  `hasDataNameDir` for a name the walk skipped, such as one under a model
  directory with no version metadata, so an unreadable name is never surplus);
  pending names are skipped and foreign-namespace rows are never compared (rows of
  a former namespace are already gone, dropped when doctor opened the catalog). No
  custom datastore reports surplus: a lazy cache is incomplete on purpose. A shortfall still repairs by
  removing the catalog database, which takes the surplus with it. Surplus alone
  is cleared row by row through `clearRows`, keeping foreign rows and the
  populated mark: the repair drains per-model writers, takes the datastore global
  lock, drains again, then recounts the surplus before clearing, so a name saved
  since the preview is kept (swamp-club#4502).

## Setup and Migration

### Initial Setup

`swamp repo init` creates a default filesystem datastore at `.swamp/`. For
another backend, run `swamp datastore setup` after init:

```bash
swamp datastore setup filesystem --path /mnt/shared/swamp-data
swamp datastore setup extension @swamp/s3-datastore \
  --config '{"bucket":"my-bucket","prefix":"my-project","region":"us-east-1"}'
```

Each setup command (`src/libswamp/datastores/setup.ts`):

1. Checks the target is accessible (writable directory or reachable S3 bucket).
2. Migrates existing runtime data from the current datastore to the new
   location (skipped with `--skip-migration`). The source is the current
   datastore's data: the outgoing extension datastore's cache, the root of a
   filesystem datastore outside the repo (`externalFilesystemDatastoreRoot`),
   or `.swamp/` (swamp-club#3238). A filesystem datastore root that is missing,
   or that holds none of the datastore subdirs (an unmounted mount point),
   stops setup before anything moves or `.swamp.yaml` changes; it is never
   replaced by `.swamp/`. The exception is a fresh namespace start
   (swamp-club#3301): `namespace set` before any setup points the current
   datastore at the repo's own `.swamp/<namespace>`, which holds only its
   `.namespace.json` or nothing. That root is not a mount point, so setup takes
   it as nothing to move rather than as inaccessible, provided `.swamp/` holds
   no un-namespaced records (the stream directories, the catalog and the
   instance-local config aside); otherwise it refuses and points at `namespace
   migrate --confirm`. Every setup keeps the namespace: v2 filesystem setup
   creates the datastore subdirs under `{path}/{namespace}` and registers the
   namespace there, refusing one another repo registered; extension setup
   skips only the copy into the cache. The namespace is kept with or without
   `--skip-migration`. A v2 namespaced datastore that holds
   data still moves to the new root without its namespace, as before. A
   destination whose real path is the migration
   source (for example `--path .swamp` on a repo already there) has nothing to
   move: setup skips the copy, the verification and the cleanup, and only
   writes the datastore block (swamp-club#3162). A destination inside one of
   the source's migrated subdirs is refused, since the copy would recurse into
   it. The catalog (`data/_catalog.db` and its sidecars, `CATALOG_FILES`) is a
   local index and is never copied. Neither are the stream directories
   (`REPO_LOCAL_STREAM_SUBDIRS`: `audit`, `telemetry`, `logs`, `files`) or the
   run logs (`.log` files under `outputs/` and `workflow-runs/`): their
   writers and readers only use the checkout's own `.swamp`, so setup leaves
   them there and the cleanup in step 5 keeps them (swamp-club#3281). The
   verification checks that every source
   file arrived (regular files with the same size, symlinks by existence), so
   local files a `.swamp/` destination already holds, such as method-run logs,
   do not fail it.
   Data moved from a filesystem datastore outside the repo is copied, never
   cleaned up from the old path, whatever the destination: other repositories
   may share that path, and deleting it would take their data too. The
   completed result then carries `sourceKept: true`, and log mode prints
   "Copied from" instead of "Moved from".
3. Pushes migrated data to the remote (extension datastores; skipped with
   `--skip-migration` or when there is nothing to push). The copy writes into
   the cache behind the sync service, so setup first calls `markDirty()` with
   no path. Otherwise a cache that an earlier setup or pull left clean (a
   committed `repoId` maps every clone to the same cache) takes the zero-diff
   fast path, and the push uploads none of the copied files
   (swamp-club#4100).
4. Hydrates the local cache from the remote (extension datastores only).
   Runs regardless of `--skip-migration`, but only if no earlier step
   reported an error.
5. Persists and cleans up, in an order that depends on the backend:
   - **extension**: removes migrated directories from `.swamp/`, only if no step
     reported an error. It then updates `.swamp.yaml` if there were no errors,
     or only timeouts (see below). Last, it registers the namespace manifest via
     `provider.registerNamespace` if `--namespace` was given.
   - **filesystem**: updates `.swamp.yaml`, then removes migrated directories.
     A crash in between leaves harmless orphaned source data, not a repo
     pointing at a cleaned-up datastore.

   Once `.swamp.yaml` names a different datastore, setup removes the local
   catalog so the next command rebuilds it from the new datastore. A kept
   catalog would miss whatever the new datastore already held
   (swamp-club#3238).

`setup extension` also takes `--namespace <slug>` and
`--hydration-strategy full|lazy`, both saved in the datastore block.

`--skip-migration` controls steps 2 and 3 (moving existing `.swamp/` data and
pushing it to the remote). It does not skip step 4 (hydration). A contributor
joining a shared datastore that already has data needs hydration even with
nothing local to migrate. Without it the cache stays empty and reads return
nothing until a manual `swamp datastore sync --pull`.

**Hydration invariant.** After `swamp datastore setup extension` succeeds with
no errors, the local cache holds every entry in the remote
`.datastore-index.json` at setup time. Datastore-tier repositories then read
consistent data without a prior `swamp datastore sync --pull`.

### Partial Failure and Retry

If `swamp datastore setup extension` fails partway (network blip, auth error,
Ctrl-C, transient 5xx), the repo stays safe and resumable:

- `.swamp.yaml` is not updated, so the repo stays filesystem-typed. If the
  only errors were sync timeouts, the type is written so the user can
  resume with `swamp datastore sync --push --timeout <big>` (see
  [Sync Timeout](#sync-timeout)).
- `.swamp/` data is not cleaned up; it stays intact for a retry.
- Objects already pushed are harmless: S3 PutObject is idempotent, so the next
  push overwrites them with identical content.

**To retry:** re-run the same `swamp datastore setup extension` command (or,
after a timeout-only failure, `swamp datastore sync --push`).

### Directory Relocation

Enabling a datastore on a repo with the default filesystem layout moves the
runtime directories (`data`, `outputs`, `workflow-runs` and the rest of
`DEFAULT_DATASTORE_SUBDIRS`) from `{repoDir}/.swamp/` to the datastore path. For
extension datastores that is the local cache (under `~/.swamp/repos/`), not
the remote. Setup prints what moved and where:

```
Relocated: data, outputs, workflow-runs now resolve under /new/path
  Moved from: /repo/.swamp
```

After setup, `DefaultDatastorePathResolver.resolvePath()` routes these
subdirectories to the new location. Code that hardcodes `.swamp/workflow-runs/`
or similar paths silently breaks. Use `swamp workflow run search --json`,
`swamp data query` or other CLI commands instead of direct filesystem access.

The migration copies files to the cache (overwriting any partial cache from an
earlier attempt), pushes to the remote (idempotent), and pulls from it. Only
then does it clean up `.swamp/` and update `.swamp.yaml`, in that order for
extension datastores (see [Initial Setup](#initial-setup)). Under
managedConfig, part of `.swamp/config` may be left out of the copy and the
cleanup (see [Setup under managedConfig](#setup-under-managedconfig)).

`swamp datastore setup filesystem` is the same: the config update waits for a
successful migration, so a partial copy leaves `.swamp.yaml` unchanged and a
retry is safe.

If setup finishes with errors, the CLI prints a retry hint so the user knows
re-running is safe.

### Migrating Between Backends

Run `swamp datastore setup` again with the new backend type. It migrates data
from the current location to the new one.

When switching **from a remote/sync-based datastore to filesystem**, the CLI
resolves the old datastore's local cache path (under `~/.swamp/repos/`) and
passes it to `datastoreSetupFilesystem` as `outgoingCachePath`. Content is
copied from the cache, not from `{repoDir}/.swamp`, which is empty for remote
datastores.

**Leaving a bucket** (swamp-club#6570). The records are in the bucket's local
cache, and the cache may be incomplete: a peer's records not pulled yet, or
content lazy hydration left on the remote. So before either setup command copies
anything, `hydrateOutgoingBucket` pulls the current datastore in full, within the
setup sync timeout. The record root is the cache, or `{cache}/{namespace}` under
the namespace the resolved config gives, never the raw `.swamp.yaml` value, which
may be an expression. Setup refuses with `datastore_records_not_carried`, and
changes nothing, when:

- the current datastore cannot be opened or pulled in full;
- the cache still reports itself lazy after the pull (`pullWholeDatastore`);
- the caller could not resolve the current bucket at all, as serve may not. Setup
  never reads `.swamp/` in its place.

`--skip-migration` is the way off a bucket that cannot be read.

A namespace that was set but never migrated leaves the records at the cache root.
The root is then the record root, and setup pulls again without the namespace,
since a scoped pull would leave those records incomplete. Only this checkout's
own cache counts as evidence, because a bucket's root can belong to another
project. Setup moves the namespace's records and gives a
`records_outside_namespace` warning in two cases:

- The cache holds records both inside and outside the namespace. Those outside may
  be copies from before a teammate ran `namespace migrate`, so setup does not
  refuse.
- The namespace holds no records and the remote root holds some.

It gives the same warning when it moves the cache root's records. The warning's
`moved` field says whose records went: `namespace`, `root` or `none`.

**Tokens minted before the namespace** (swamp-club#6596). Their secrets stay at the
bucket's root `_control/token-secrets/` until a token command or serve carries them
into the namespace, so a move made before that would lose them. Setup reads the
root through a sync service of its own and adopts a secret under the rules of
`importRootTokenSecrets`, in memory, only when this repository's token records
claim it (`root_token_secrets_adoption.ts`). A server token's record holds the
SHA-256 of its secret, so another project's token of the same name is never taken.
Enrollment tokens, and server tokens minted before the fingerprint existed, match
by name alone. Secrets under an external key cannot be checked and are not
adopted. Every other key at the root stays, since a carried pending run would
execute, and `control_plane_left_behind` counts them when the namespace has no
control plane of its own.

**Bucket to bucket.** `isSameDatastoreTarget`
(`src/domain/datastore/datastore_target.ts`) tells a move from a re-run by type,
resolved path, resolved config and namespace. A re-run migrates nothing. Any
config difference counts as a move, a tuning key included: that costs a redundant
push, while the opposite mistake loses records.

The records normally move within the default cache directory,
`~/.swamp/repos/{repoId}/`, whose sync bookkeeping belongs to the old remote.
Read against a new remote that already holds data, the old last-synced index makes
every local record look like a peer's deletion, and the extension removes it. So
the move never pushes from that cache. `stageCache`
(`src/infrastructure/persistence/staged_cache.ts`) gives setup an empty sibling,
`{cache}.incoming`. The records are copied there with `migrateDatastore`, and the
push, control-plane carry and hydration run against it. The move needs disk space
for a second copy of the cache. Then setup:

1. records the directory as belonging to no datastore, renames the old cache to
   `{cache}.outgoing` and the staged one into its place, then records it as the
   new datastore's;
2. writes `.swamp.yaml`, and puts both caches back if that fails;
3. deletes `{cache}.outgoing`, or keeps it when it holds config files that lost to
   the new datastore's (`remote_config_tier_kept` names the path).

The caches swap first because a push that timed out leaves the new bucket
incomplete. A crash between steps 1 and 2 leaves the repository on the old bucket,
with a directory that is no longer its own, so the next command starts an empty
cache and pulls the old bucket again. The next setup drops a leftover
`.incoming`, restores an `.outgoing` with no cache beside it, and otherwise
renames it and reports it in a `previous_cache_kept` warning.

The old bucket keeps its contents. Stop other writers first: a command that writes
during the move reaches only the old bucket.

A repository whose cache is not the default directory moves into the directory of
the new datastore, and its old cache is kept and named in `previous_cache_kept`.
So is the old cache when `--skip-migration` moves between buckets. When the
current datastore cannot be opened and the repository has more than one cache,
setup refuses rather than guess which holds the records.

### One cache per datastore

A cache's sync bookkeeping (a commit counter and the last-synced index) describes
one remote. Read against another, an equal counter makes a pull skip everything,
and a different one makes local records look like a peer's deletions
(swamp-club#6619). Setup is not the only way to change remotes: a teammate's
`.swamp.yaml` arrives with a `git pull`, and `SWAMP_DATASTORE` overrides it. So
`resolveDatastoreConfig` gives each datastore its own directory
(`src/infrastructure/persistence/cache_directory.ts`):

- `~/.swamp/repos/{repoId}/` belongs to the first datastore that uses it, recorded
  beside it in `{repoId}.datastore.json`. A cache from before the record is taken
  as the current datastore's, so an upgrade downloads nothing. If its bookkeeping
  was already another bucket's, nothing can tell: delete the cache.
- Only a directory with no record can be claimed, by one exclusive create. An owned
  directory stays its owner's even once deleted, and one whose record is damaged or
  marks an unfinished move is trusted by no datastore. So processes that start at
  once on different datastores never share one.
- Any other datastore uses `~/.swamp/repos/{repoId}-{hash}/`. It starts empty, as
  on a new machine, and a warning names the older cache, which is left alone: a
  running serve may be using it, and it may hold changes never pushed.
- The hash (`datastoreLocationKey`) covers type, bucket, prefix and endpoint for S3
  and GCS. For any other type it covers the whole config but its sensitive fields,
  so changing a tuning key there costs a download. The namespace is left out, since
  one cache holds every namespace.
- The unpublished-version and run-marker folders are named after the cache, so they
  stay with the datastore they were written for.
- `_catalog.db` is the checkout's, so it records which cache it was filled from and
  is rebuilt when that changes.

A provider that returns its own `resolveCachePath`, a format 3 datastore and a
checkout working through serve are not covered.

### Setup under managedConfig

Setup rewrites only the `.swamp.yaml` datastore keys it owns: `type`, `path`,
`config`, `directories`, `namespace` and `hydrationStrategy`.
`mergeSetupDatastoreBlock` (`src/domain/datastore/datastore_config.ts`) keeps
the keys in `SETUP_PRESERVED_DATASTORE_KEYS` (`managedConfig`, `exclude`) from
the existing block. A re-run or a backend switch therefore never turns
managedConfig off. Keys from an old backend are still dropped.

Under managedConfig, the repo's own `.swamp/config` is not always the config
tier, so setup classifies it before migrating (`classifyInRepoConfig`). It
compares that directory with the current datastore's resolved tier path
(`resolveConfigTierPath` in `src/cli/resolve_datastore.ts`, the same resolver
startup uses):

- **Tier** (a filesystem datastore at `.swamp`): `config` migrates with the
  datastore. `config/pulled-extensions` stays: it is neither copied nor removed,
  because pulled extension sources stay in the repo (swamp-club#2612). If
  `.swamp/config` is a symlink, cleanup leaves the link alone rather than
  deleting the files of its target.

  On an extension setup, the remote may already hold a config tier, for example
  when a second repo joins a shared datastore that was migrated already. Before
  anything is copied, setup pulls the remote `config/` into the cache
  (`subdirs: ["config"]`, the namespace, and `metadataOnly` under lazy
  hydration) within the setup sync timeout (swamp-club#2844). If that pull
  fails, timeout included, setup stops: nothing is copied, pushed or cleaned
  up, and `.swamp.yaml` is not rewritten. This has to cover timeouts, because
  committing the new datastore without migrating would make a retry classify
  the tier as instance-local. `listConfigTierConflicts` then lists the local
  tier files, other than pulled extensions, that already exist in the cache,
  and `planConfigTierMerge` (`src/domain/datastore/datastore_config.ts`)
  applies the rule that the remote copy wins:
  - No clashing file is copied, so none is pushed.
  - A clashing local copy that differs stays in `.swamp/config`.
  - An identical copy is cleaned up as usual.
  - The migration sentinel always differs, so it is never kept or reported.
  - Local-only files migrate.

  The differing paths are listed in a `remote_config_tier_kept` warning, which
  appears in `warnings` in JSON output. An extension that ignores `subdirs`
  pulls everything at this point. That is still correct, only slower.

  The comparison is against the cache, so a retry after a push that failed
  can find every config file already there and copy nothing. Setup still
  pushes and cleans up in that case. Two more cases count as differing: a
  local directory where the cache has a file, and a file that cannot be read.
- **Instance-local** (the tier is elsewhere, or the current datastore cannot be
  resolved): `.swamp/config` holds only this instance's pulled extension
  sources and the transitional auto-resolve lockfile. Setup leaves it out of
  the copy, the push and the cleanup. Otherwise the push would upload it over
  the shared remote tier (swamp-club#2837).

The filesystem branch applies these skips only when it migrates from `.swamp`.
An outgoing extension cache's `config` is the real tier and migrates as usual.

After a setup that fully succeeded, setup checks that the new datastore's config
tier holds config (swamp-club#2845). `inspectManagedConfigTier` re-reads the
rewritten `.swamp.yaml` and, when managedConfig is on, resolves the tier with
`resolveConfigTierPath`. `isConfigTierPopulated`
(`src/domain/datastore/managed_config_migration.ts`) counts the tier as
populated when it holds the migration sentinel or any entry in `models/`,
`workflows/` or `vaults/`. The sentinel alone is not enough, because the
`.swamp.yaml` flag alone turns managedConfig on and definitions can then be
created in a tier that was never migrated. An empty tier gets an
`empty_config_tier` warning that names the tier path and
`swamp datastore config migrate`; in JSON output it is an entry in `warnings`
with that `code`, beside the `existing_namespaces` warning. Setup skips the
check when the tier cannot be resolved, and after an extension setup that only
timed out, since a partial transfer proves nothing about the remote. Under lazy
hydration the setup pull already brings `config/` down in full, so before
warning, setup only asks the sync service's `hydrateFile` for the sentinel,
only when the tier lies inside the cache, and within the setup sync timeout
(`runBoundedSync`), so a stalled remote cannot hang setup. `swamp serve`'s
`datastore.setup.extension` handler does not forward setup warnings.

### Health Verification

The per-command entry points only do a light accessibility check
(`src/cli/repo_context.ts`):

- **Filesystem**: `requireInitializedRepo()` and
  `requireInitializedRepoReadOnly()` `Deno.stat` the path and fail only if it
  exists and is not a directory. A missing directory is allowed; it is created on
  first write. Writability is not tested.
- **Extension datastores**: the write path creates the cache directory if needed
  and creates the sync service. The read-only path does the same with no lock
  and no health check. Neither calls `createVerifier()`.

Full health checks (`DatastoreVerifier.verify()` from `createVerifier()`, or
`filesystem_datastore_verifier.ts`) run in `swamp datastore status`,
`swamp datastore setup`, `swamp doctor datastores`, and at `swamp serve`
startup. `swamp datastore status` shows config, health, latency, directories and
exclude patterns. In a serve-mode checkout its health is serve's, never the
storage's: one authenticated `GET locks` through the checkout's binding, where
any answer (an older serve's 405, a retryable `serve_not_leader` while a leader
adopts kept leases) is healthy, a refusal is unhealthy naming serve's code, and
no answer is unreachable; no datastore extension is loaded (swamp-club#4281).

## Implementation Files

### Domain Layer

| File | Purpose |
|------|---------|
| `src/domain/datastore/datastore_config.ts` | `DatastoreConfig` union type, directory lists |
| `src/domain/datastore/datastore_path_resolver.ts` | `DatastorePathResolver` interface |
| `src/domain/datastore/datastore_pattern_matcher.ts` | Gitignore-style glob compiler |
| `src/domain/datastore/datastore_health.ts` | `DatastoreVerifier` interface |
| `src/domain/datastore/datastore_migration_service.ts` | File copy + verification for migration |
| `src/domain/datastore/distributed_lock.ts` | `DistributedLock` interface, `LockInfo`, `LockTimeoutError` |
| `src/domain/datastore/datastore_types.ts` | Datastore type name parsing/validation |
| `src/domain/datastore/datastore_format.ts` | Format marker parsing and the supported-format check; lost-marker advice and `LostDatastoreFormatMarkerError` (swamp-club#3617) |
| `src/domain/datastore/datastore_storage.ts` | `storage/1` and its optional capabilities: `TempFileSweeper`, `ChunkStatReader`, `ChunkStaging`, `ChunkDirectorySync`, `ChunkQuarantine` |
| `src/domain/datastore_v3/chunk_store.ts` | `ChunkStore`: size-aware presence, `syncStored`, `ChunkBatch` (one chunk barrier per commit group), and `refOf`/`putParts`/`verifyParts` for the checkout-copy guard |
| `src/domain/datastore_v3/chunk_collector.ts` | Chunk GC: sweep, restore, and the verify pass that moves damaged chunks aside |
| `src/domain/datastore_v3/read_model.ts` | `ReadModel` port, `UnreadableRecord`, `UnreadableRecordError`, `CheckoutCopyAtRiskError` |
| `src/domain/datastore_v3/partition_key.ts` | v3 `PartitionKey` and `partitionOf()`, the only way to build a key |
| `src/domain/datastore_v3/writer_lease.ts` | The fenced writer lease over create-only control-plane records (swamp-club#3359) |
| `src/domain/datastore_v3/record_key.ts` | v3 `RecordKey`: the cache-layout path an op projects to |
| `src/domain/datastore_v3/blob_ref.ts` | v3 `BlobRef`: content stored as a chunk |
| `src/domain/datastore_v3/intent.ts` | v3 typed intents and `intentPartition()` |
| `src/domain/datastore_v3/op.ts` | v3 ops (`put`, `tombstone`, `data-version`, `lease`) and their factories |
| `src/domain/datastore_v3/commit.ts` | v3 `Commit` envelope |
| `src/domain/datastore_v3/partition.ts` | v3 `Partition` aggregate, its commit rules, and its snapshot and restore |
| `src/domain/datastore_v3/commit_store.ts` | v3 `CommitStore` port and `CommitStoreCorruptError` |
| `src/domain/datastore_v3/identity_factories.ts` | Identity factories for runs, auto-definitions and outputs |
| `src/domain/datastore_v3/commit_log_unit_of_work.ts` | v3 `CommitLogUnitOfWork`, `TypedChange` and `ContentSource` ports |
| `src/domain/datastore/unit_of_work.ts` | `UnitOfWork`, `StagedChange` and the `UnitOfWorkBinding` port |
| `src/domain/datastore/datastore_target.ts` | Whether two resolved datastore configs are the same datastore |
| `src/infrastructure/persistence/cache_directory.ts` | Which directory caches a repository's datastore, and whose it is |
| `src/infrastructure/persistence/staged_cache.ts` | The second cache a bucket-to-bucket move builds, and its swap |
| `src/infrastructure/persistence/whole_pull.ts` | A full pull that also completes a lazy cache |
| `src/infrastructure/persistence/namespace_manifest.ts` | `.namespace.json` read/write for filesystem datastores |
| `src/infrastructure/persistence/sync_error_diagnostic.ts` | Turns sync failures into user-facing summaries |
| `src/infrastructure/persistence/lockfile_repository.ts` | Extension lockfile persistence (local or managed-config tier) |
| `src/domain/extensions/bundle_freshness.ts` | Content-fingerprint bundle invalidation |

### Infrastructure Layer

| File | Purpose |
|------|---------|
| `src/infrastructure/persistence/default_datastore_path_resolver.ts` | Path resolver with compiled patterns |
| `src/infrastructure/persistence/filesystem_datastore_verifier.ts` | Filesystem health check |
| `src/infrastructure/persistence/datastore_sync_coordinator.ts` | Global sync lifecycle (lock + pull/push) |
| `src/infrastructure/persistence/file_lock.ts` | File-based distributed lock (advisory lockfile) |
| `src/infrastructure/persistence/datastore_format_marker_reader.ts` | Reads the format marker without writing |
| `src/infrastructure/persistence/datastore_format_guard.ts` | `ensureSupportedDatastoreFormat`: read, check, debug log; `lostDatastoreFormatMarker` |
| `src/infrastructure/persistence/datastore_format_marker_writer.ts` | Durable format marker writes |
| `src/infrastructure/persistence/fs_datastore_storage.ts` | `FileSystemStorage`: staged chunks synced before their renames, chunk stats, the directory barrier and its durable-chunk memo, the macOS ordering barrier and its per-device fallback, quarantine |
| `src/infrastructure/persistence/barrier_sync.ts` | `barrierSync`: macOS `F_BARRIERFSYNC` through libc over FFI |
| `src/infrastructure/persistence/ordered_sync.ts` | The v2 write-sync policy: `fullWriteSync`, `orderedWriteSync` and its per-device fallback, `selectDurableWriteSync` |
| `src/infrastructure/persistence/sync_directory.ts` | `syncDirectory`: directory fsync shared by the read model and chunk storage |
| `src/infrastructure/datastore_v3/v3_datastore.ts` | `openV3Datastore`, `initializeV3Datastore`, `isFreshV3Skeleton`, `restoreV3FormatMarker` |
| `src/infrastructure/datastore_v3/sqlite_read_model.ts` | `SqliteReadModel`: catch-ups, the reboot check, the checkout-copy guard, at-risk copies, unreadable records |
| `src/infrastructure/datastore_v3/read_model_state.ts` | `_read_model_v3.db`: the read model's state, `unreadable_records`, `at_risk_copies`, `written_files` |
| `src/infrastructure/datastore_v3/unreadable_content_lookup.ts` | The v3 `UnreadableContentLookup` behind loud reads |
| `src/infrastructure/persistence/unreadable_records.ts` | Loud reads in the repositories: `unreadableRecordsUnder`, `warnUnreadableLeftOut` (one warning per listing), `mayBeUnreadableError` |
| `src/infrastructure/datastore_v3/v3_content_inspection.ts` | `inspectV3Content`: the read-only `v3_content` doctor check |
| `src/infrastructure/datastore_v3/interrupted_writer_recovery.ts` | The writer marker (written durably) and the interrupted-writer recovery |
| `src/infrastructure/datastore_v3/sqlite_commit_store.ts` | v3 `SqliteCommitStore`: `commits.db` over `node:sqlite` (dormant) |
| `src/infrastructure/persistence/unit_of_work_binding.ts` | The unit-of-work binding registry `signalChange` routes by |
| `src/infrastructure/datastore_v3/commit_log_unit_of_work.ts` | v3 commit-log unit of work and its `CommitSink` outbox seam |
| `src/domain/datastore_v3/commit_outbox.ts` | The commit outbox's rules: entries, the fence chain, the recovery plan, the retry bound (swamp-club#3490) |
| `src/infrastructure/datastore_v3/sqlite_commit_outbox.ts` | `SqliteCommitOutbox`: `commits-outbox.db` beside the commit store |
| `src/infrastructure/datastore_v3/outbox_commit_sink.ts` | A v3 handle's commit sink: the fenced append with the outbox |
| `src/infrastructure/datastore_v3/commit_outbox_recovery.ts` | `recoverCommitOutbox`: lands, settles or drops a dead writer's entries |
| `src/infrastructure/datastore_v3/commit_log_root.ts` | `runInCommitLogRoot` and the run-outcome disposition (dormant) |
| `src/infrastructure/datastore_v3/v3_writer_lock.ts` | The process's hold on a v3 datastore's fenced writer lease: refcount, renewal, busy and fenced errors (swamp-club#3359) |

### Application Layer (libswamp)

`src/libswamp/datastores/` has one generator per command: `setup.ts`,
`status.ts`, `sync.ts`, `lock.ts`, `compact.ts`, `migrate_index.ts`,
`type_search.ts`, `namespace_set.ts`, `namespace_unset.ts`,
`namespace_migrate.ts`, `namespace_list.ts`, `doctor_datastores.ts`.

### CLI Layer

| File | Purpose |
|------|---------|
| `src/cli/resolve_datastore.ts` | Config resolution (env > CLI > yaml > default) |
| `src/cli/repo_context.ts` | Wires datastore into repo lifecycle, `createDatastoreLock()` factory |
| `src/cli/commands/datastore.ts` | `swamp datastore` command group |
| `src/cli/commands/datastore_status.ts` | `swamp datastore status` |
| `src/cli/commands/datastore_log.ts` | `swamp datastore log` (v3 commit log) |
| `src/cli/commands/datastore_setup.ts` | `swamp datastore setup` (filesystem + extension) |
| `src/cli/commands/datastore_sync.ts` | `swamp datastore sync` (manual) |
| `src/cli/commands/datastore_lock.ts` | `swamp datastore lock` (status + release) |
| `src/cli/commands/datastore_namespace.ts` | `swamp datastore namespace set/unset/migrate` |
| `src/cli/commands/datastore_namespaces.ts` | `swamp datastore namespace list` |
| `src/cli/commands/datastore_catalog_pull.ts` | `swamp datastore catalog pull` |
| `src/cli/commands/datastore_compact.ts` | `swamp datastore compact` |
| `src/cli/commands/datastore_migrate_index.ts` | `swamp datastore migrate-index` |
| `src/cli/commands/datastore_type_search.ts` | `swamp datastore type search` |
| `src/cli/commands/datastore_config_migrate.ts` | `swamp datastore config migrate` |
| `src/cli/commands/datastore_claim.ts` | `swamp datastore claim` (direct or through serve) |
| `src/cli/commands/datastore_release.ts` | `swamp datastore release` (direct or through serve) |
| `src/cli/commands/doctor_datastores.ts` | `swamp doctor datastores` |
| `src/presentation/renderers/datastore_status.ts` | `swamp datastore status` rendering |
| `src/presentation/renderers/datastore_sync.ts` | `swamp datastore sync` rendering |
| `src/presentation/renderers/datastore_lock.ts` | `swamp datastore lock` rendering |
| `src/presentation/renderers/datastore_setup.ts` | `swamp datastore setup` rendering |
| `src/presentation/renderers/datastore_compact.ts` | `swamp datastore compact` rendering |
| `src/presentation/renderers/datastore_compact_history.ts` | `swamp datastore compact --history` rendering |
| `src/presentation/renderers/datastore_claim.ts` | `swamp datastore claim` rendering |
| `src/presentation/renderers/datastore_release.ts` | `swamp datastore release` rendering |
| `src/presentation/renderers/datastore_migrate_index.ts` | `swamp datastore migrate-index` rendering |
| `src/presentation/renderers/datastore_namespace_set.ts` | `swamp datastore namespace set` rendering |
| `src/presentation/renderers/datastore_namespace_unset.ts` | `swamp datastore namespace unset` rendering |
| `src/presentation/renderers/datastore_namespace_migrate.ts` | `swamp datastore namespace migrate` rendering |
| `src/presentation/renderers/datastore_namespace_list.ts` | `swamp datastore namespace list` rendering |

## Managed Config Deployment Architecture

With `managedConfig: true` in `.swamp.yaml`, behavior definitions, workflow
definitions, vault configs and the extension lockfile live in the datastore's
`config/` tier instead of the repo's top-level directories. Pulled extension
sources do not: each checkout keeps its own in `.swamp/config/pulled-extensions`
(swamp-club#2612), and a managed-config serve restores the ones the lockfile
pins at boot (see the pod boot sequence below). This allows stateless pod
deployments, with the datastore (e.g. S3) as the only source of truth for
configuration.

### Where mutations write

Every CLI command and serve handler that changes config-tier files writes to the
`config/` subdirectory resolved by `DatastorePathResolver`, then pushes to the
remote through `src/cli/managed_config_sync.ts`: `runManagedConfigMutation` for
definitions and vault configs (a bulk mark staged through the command's root
unit, which pushes it), and the per-path helpers for the extension
lockfile:

| Mutation type | Config-tier path | CLI push | Serve push |
|---------------|-----------------|----------|------------|
| Behavior definition create/edit | `config/models/` | `runManagedConfigMutation` (bare mark staged through the root, root pushes) | `ctx.syncService.pushChanged` |
| Behavior definition delete | `config/models/` | Per-behavior lock push as its root unit's flush, which `managedConfigPushFailure` turns into `ManagedConfigUnpublishedError` after a completed delete | Via per-behavior lock flush |
| Workflow definition create/edit | `config/workflows/` | `runManagedConfigMutation` (bare mark staged through the root, root pushes) | `ctx.syncService.pushChanged` |
| Vault config create/migrate | `config/vaults/` | `runManagedConfigMutation` (bare mark staged through the root, root pushes) | `ctx.syncService.pushChanged` after marking the config file (and, for migrate, the old one) |
| Extension pull/install/rm/update | `config/upstream_extensions.json` (sources stay in the repo's pulled root until swamp-club#2612) | Managed lockfile transaction: fetch, change and publish exactly the lockfile at its root's checkpoint under the global lock; none when the datastore-extension exemption records into the in-repo lockfile | Managed lockfile transaction, inside the handler's exclusive sync gate, publishing at the checkpoint of the root it opens for each run; a failed publish is logged and left pending |
| Search install, `repo upgrade`, `doctor extensions --repair` | `config/upstream_extensions.json` | Managed lockfile transaction | — |
| Auto-definitions (direct type execution) | `.swamp/auto-definitions/` (datastore subdir, not config tier) | Via flush coordinator | Via per-behavior lock flush |

A CLI config write whose push fails, or times out, exits non-zero with
`ManagedConfigUnpublishedError` (code `managed_config_unpublished`). A deferred
helper that cannot resolve the datastore after the write fails the same way,
as does a lockfile that cannot be read after the command. The local write is
kept, never rolled back, and the error names `swamp datastore sync --push` as
the retry. `behavior delete` fails this way only when its lock flush fails after
the delete completed; a flush failure while an earlier error propagates is
logged, so it cannot replace that error (swamp-club#2752).

The extension lockfile is the exception: a failed publish records the change
itself (a `LockfileDelta`) in `.swamp/managed-config-lockfile-unpublished`
(`pending_lockfile_publish.ts`), and the error names `swamp extension install`
as the retry. Any later lockfile transaction fetches the datastore's lockfile,
replays the recorded change onto it and publishes, whether or not it changed
anything itself, then clears the record. Commands that report a result per
extension (`extension install`'s restore, `extension update`,
`doctor extensions --repair`) count an extension whose only failure was the
publish as done, and exit non-zero with the publish error after the report.
While a recorded change cannot be published, any extension write, including
the `extension rm` preview, fails with the publish error first, since it
publishes the recorded change before reading or changing anything. That error
says an earlier change is still unpublished and that this command did not
change the lockfile, rather than that its own change was saved.
`datastore sync --push` and a full
`datastore sync` clear only a record from an older swamp that holds no change
(swamp-club#2838).

Auto-definitions are a normal datastore subdirectory
(`DEFAULT_DATASTORE_SUBDIRS` includes `auto-definitions`). They sync through the
usual write-command lifecycle (pull on lock acquire, push on flush), not the
config-tier push.

### Extension commands and the chicken-and-egg

Under managed config on an extension-backed datastore (S3, GCS), the extension
lockfile lives at the datastore's config base, but finding that base needs the
datastore extension, which is itself a pulled extension. swamp breaks the loop
at startup (`configureStartupExtensions` in `src/cli/mod.ts`,
swamp-club#2483):

1. **Datastore extensions are found on disk.** The datastore-kind loader scans
   both in-repo pulled roots (`.swamp/config/pulled-extensions` and the
   pre-migrate `.swamp/pulled-extensions`) for extension roots whose manifest
   name matches their path and whose `datastores/` has sources, deduped by
   name with the managed root preferred. It reads no lockfile, so it works
   whichever lockfile recorded the extension, including right after
   `datastore config migrate`. A directory it cannot read is skipped with a
   warning. Reconcile walks and exempts those sources the same way at every
   construction site. As a result, datastore code under
   either root loads whether or not a lockfile lists it, at the same trust
   level as repo-local `extensions/`: an extension a teammate removed from the
   shared lockfile, or a copy left under the legacy root after migrate, keeps
   loading until its directory is deleted.
2. **The base is resolved once, installed-only.** Startup calls
   `ensureManagedConfigBase` with `autoResolve: false`: nothing is installed
   from the network before logging starts. Filesystem datastores always
   resolve; extension-backed ones skip this for thin clients (`--server`,
   `SWAMP_SERVE_URL`, `SWAMP_SERVER_URL`), and the loaders resolve on first
   use instead.
3. **The registry records provenance.** A base from the datastore resolver is
   *resolved*; the in-repo `.swamp/config` fallback is *unresolved*. The last
   resolved registration wins and a fallback never replaces a resolved base,
   so the base cannot move within a process.
4. **Loaders read the lockfile path when they load.** Reconcile and the
   missing-source-files check run only once the base is resolved; if startup
   had to skip them, they run once, best-effort, when a loader first finds it
   resolved. A missing lockfile is normal and silent; an unreadable one warns.
   When resolution fails on an extension-backed datastore, a fallback checks
   only the datastore extension's entry in the in-repo lockfile, the one
   readable without a base, once per process: a truncated tree or version
   drift warns with the reason and `swamp extension pull <name>@<pin>
   --force`, which the exemption in point 5 lets record in-repo. An extension
   gone from disk is skipped, as the command auto-installs it, and one pinned
   only in the datastore's own lockfile cannot be checked until the base
   resolves. An in-repo pin older than the version on disk is a leftover of
   an earlier auto-resolve that the team's lockfile has moved past, so that
   entry is skipped rather than suggest a downgrade. Startup looks nothing up
   in the registry, so a datastore extension whose name is not a prefix of
   the datastore type is not recognised.
5. **Writes refuse a guessed base.** Extension write commands (`pull`,
   `update`, `rm`, `install`, search's install, `doctor extensions --repair`)
   go through `resolveManagedLockfileForWrite`. It resolves the base as other
   commands do, auto-installing a missing datastore extension, so a fresh
   checkout or CI job needs no extra step. Only when the base is still
   unresolved (the extension could not be installed, for example from an
   untrusted collective or with the registry unreachable, or it does not
   load) does it throw `ManagedConfigUnresolvedError` (code
   `managed_config_unresolved`) rather than write to the in-repo guess. Its
   remedy is `swamp extension pull <datastore extension>` (with `--force` if
   it is installed but fails to load), then `swamp datastore sync --pull`.
   That pull is the one exception: `extension pull`, `extension update` or
   search's install naming the datastore extension itself (#445) records into
   the in-repo lockfile while the base is unresolved and skips the publish,
   and the next command resolves from the on-disk scan. With the base
   unresolved, `repo upgrade` skips its install pass and the
   untrusted-collectives check, and reports `installSkipped` and
   `untrustedCollectivesSkipped`; `doctor extensions` skips its rescan and
   repairs but still reports, with the reason in `rescanSkipped`; `extension
   update --check` reads the in-repo fallback and marks its result
   `lockfileSource: "fallback"`.

The auto-resolver records installs in the in-repo
`.swamp/config/upstream_extensions.json`, never the datastore's lockfile, which
pulls would overwrite, and it never publishes. It reads pinned versions and
checksums from the datastore's lockfile once the base resolves (the resolved
entry wins), so a fresh checkout auto-installs the team's pin (#465). After an
install it reports each entry it recorded in this checkout only, with a reason
(`recorded_locally` in JSON): an extension from a collective the repo's marker
trusts can be shared with `swamp extension pull <name>@<version> --force`;
one trusted only through the user's login stays local; a dependency is shared
with the extension that depends on it, at the version that pull resolves; and a
name the team's lockfile already pins needs nothing. `--force` is needed
because pull reads the auto-resolved files as conflicts when the shared
lockfile has no entry for them. When files that no lockfile records block an
install, it reports `unrecorded_on_disk` with that forced pull rather than
failing silently.

Sharing is that explicit pull (or search's install), which records the entry in
the datastore's lockfile through the managed lockfile transaction. Before a
pull over an extension recorded only in the in-repo lockfile, the command warns
when its files or its dependencies' files carry local edits, since with no
shared entry the pull keeps none of them. After the transaction returns,
`clearAfterPull` (`src/libswamp/extensions/clear_superseded_local_entries.ts`)
removes the names the datastore's lockfile now holds from the in-repo lockfile
and deletes the paths only those entries recorded (an old
`.swamp/pulled-extensions/skills` dir), under the pulled-extensions lock. It
skips any path another entry in either lockfile claims, any path outside the
entry's own pulled root, bundle dirs or the pulled skills dir, and any path
reached through a link. It never removes the repository's datastore extension,
an extension shipping datastore code, or their dependencies, and keeps
everything when it cannot read their manifests. A leftover in-repo entry is
harmless: the resolved entry wins on read.

Every install into either lockfile also reads the other one's names
(`otherLockfileNames`, `src/infrastructure/persistence/installed_entries.ts`)
when it works out the nested roots inside the extension it replaces, so a
nested extension survives a reinstall of its parent whichever lockfile records
it; the restore's local-edits check reads them the same way. An unreadable
other lockfile, after one retry, stops the install rather than risk dropping a
nested extension. `doctor extensions --repair` repairs an extension only the
in-repo lockfile records the way the auto-resolver installs it: at that
entry's pin, into the in-repo lockfile, without reinstalling dependencies the
team pins, and without publishing it.

Loaders, the reconcile orphan rule, the missing-files check and
`extension list` read the in-repo entries read-only alongside the resolved
lockfile (the resolved entry wins). An auto-resolved entry whose directory and
source files are all gone awaits reinstall on next use, so neither the
missing-files check nor `extension list` reports it (`isAbsentFromDisk`,
mirroring the auto-resolver's `missing` inspection). `update`, `rm` and
`install` act on the resolved lockfile only, and workflows from auto-resolved
extensions stay invisible to the workflow loaders, as before.

The resolved lockfile is a cache file, and the datastore stores each file
last-writer-wins, so publishing it from a stale cache would erase entries
other checkouts added. Extension writes therefore run in a managed lockfile
transaction (`ManagedLockfileTransaction`, swamp-club#2838) on
extension-backed datastores:

1. Download, verify and extract outside any lock.
2. Take the datastore global lock (`datastoreGlobalLock`, namespace-aware),
   fetch the shared lockfile with a `config`-scoped `pullChanged`, and replay
   any change an earlier transaction failed to publish.
3. Under the pulled-extensions lock, apply the change to the lockfile.
4. Record the whole outstanding change (any earlier record merged with what
   this change did to the lockfile it started from) in
   `.swamp/managed-config-lockfile-unpublished`, publish exactly the
   lockfile, clear the record, and release the global lock. This also runs
   when the change throws after writing the lockfile.

A process killed during step 3 (Ctrl-C during a dependency download, say)
records nothing: the next fetch replaces the local lockfile, and the
interrupted change must be run again. Any earlier record is untouched.

`extension rm`'s preview, `extension update`'s target selection and
`extension install`'s restore fetch under the lock first, so they read what
other checkouts wrote. `repo upgrade`'s install pass does not: it restores
from the local lockfile, so an upgrade with nothing to restore never contacts
the datastore, while each entry it does install still goes through a
transaction. If that pass fails to publish, the upgrade result is reported
first and the command then exits with the publish error. A dependency that the fetched lockfile lists but whose
files are missing from this checkout is installed at the version it pins, not
skipped. When the fetch fails nothing changes
(`ManagedLockfileUnavailableError`); when the publish fails the change stays
recorded and the next extension write replays it onto a fresh fetch. The error
names `swamp extension install` as the retry, since it fetches and replays;
`swamp datastore sync --push` would publish the stale local copy. In
`swamp serve` the handlers take the global lock inside their exclusive sync
gate, and a failed publish is logged and left pending. A command already
holding the global lock (the sync coordinator) does not take it again.
Filesystem datastores and repos without managedConfig skip all of this.

`extension install`'s restore and `extension update` choose their targets
from one fetch, then install each target in its own transaction after its
download. Another checkout that changes one of those entries in between
(updates or removes it) can have that change reverted when this checkout
reaches the entry. The window is the length of the loop; closing it needs a
re-check of each entry under the lock, tracked as a follow-up.

The fetch is a scoped pull under the lock, and a scoped pull's slow path
re-downloads any `config/` file that differs from the datastore's index. A
config write another process on the same checkout made and has not pushed
yet can therefore be overwritten; the lockfile itself is protected by the
pending-change record.

The lockfile's own advisory lock (`LockfileRepository`) is a sibling file
named exactly `.lock`, which datastore sync excludes in both directions, so a
push never uploads it to other checkouts. Everyone writing that lockfile shares
it: repos on a shared filesystem datastore and worktrees sharing a cache.

Dependencies are the one exception to "downloads outside every lock": they
install inside the parent's apply, whether a dependency needs installing is
only known from the lockfile read under the lock, so their downloads run while
the global lock is held. The CLI holds the global lock through the sync
coordinator, whose SIGINT handler releases it on Ctrl-C.

### Pod boot sequence under managed config

Recommended init container sequence for a stateless pod:

1. **Create `.swamp.yaml`**: copy in the marker file with the datastore config
   and `managedConfig: true`.
2. **`swamp datastore setup extension`**: configure the datastore backend.
3. **`swamp datastore sync --pull`**: hydrate the local cache from the remote,
   including `config/` (definitions and the lockfile). Pulled extension sources
   are not loaded from the remote (swamp-club#2612). `swamp serve` restores
   them itself at boot; step 5 covers a checkout that does not run serve.
4. **`swamp datastore config migrate`**: idempotent. First boot copies local
   config into the datastore tier and pushes; later boots the datastore's
   sentinel, pulled before the check, skips the copy, and a re-run after a
   failed push publishes the migration. Either way it sets
   `managedConfig: true` in `.swamp.yaml` if missing, so a repo joining an
   already-migrated datastore is configured too.
   On a first boot against an empty remote, step 2 warns that the config tier is
   empty (`empty_config_tier`); this step populates it.
5. **`swamp extension install`** (checkouts that do not run serve): restore
   pulled extensions whose source files are missing from the repo's pulled
   root. It records into the config-tier lockfile and pushes the lockfile, so
   it needs the writer lease and blocks while a serve holds it. Sources are not
   pushed.

The order matters: step 3 hydrates the lockfile that step 5 records into, so
step 5 does not replace the team's entries. Each step auto-installs the
datastore extension if it is missing. When the datastore extension's
collective is not trusted (so it cannot auto-install), pull it explicitly
with `swamp extension pull <datastore extension>` before step 2.

A pod that runs `swamp serve` needs no step 5. Between the boot config pull and
loading extensions, serve restores every team lockfile entry whose files are
all absent from its pulled root, or whose manifest names another version than
the pin (`restorePinnedExtensions` in `src/cli/managed_config_sync.ts`); its
config poller runs the same restore on each lockfile change. It uses `extensionInstall`'s restore mode at
the pinned version, channel and checksum, and opens no managed lockfile
transaction. So it takes neither the global lock nor the writer lease. It
never writes the lockfile: it refuses an extension the lockfile does not pin,
and keeps an entry whose file list differs from the archive's, with a warning.
That lets every node of a team restore while another node writes. A
truncated tree of the pinned version and content drift are left to the startup
warning, so local edits on a persistent disk are never overwritten; a tree at
another version is replaced only once the pinned archive has downloaded and
verified.
A failed restore (registry unreachable, checksum mismatch) is a warning naming
`swamp extension install --server`, and serve still boots. A registry lookup or
checksum call left unanswered for 20 seconds ends the restore, so an outage
delays boot by about that much whatever the number of missing extensions, while
a slow registry that keeps answering, or a long download, is waited for.

Secrets seeded on a pod reach methods in-process only, never their child
processes; see
[vaults § Secret Handoff Beyond the Method](../primitives/vaults.md#secret-handoff-beyond-the-method).

### Recovery from missing-extensions state

When a pod boots and logs "N pulled extension(s) have missing source files":

1. **On the pod (or its image's init step):**
   ```bash
   swamp extension install --repo-dir /path/to/repo
   ```
   This restores the source files locally. Sources are not pushed to the
   remote, so each pod restores its own. A serve restores absent entries at
   boot, so restarting it is usually enough. If serve is already running on the
   pod, follow with `swamp serve reload` or restart it so the restored types
   register.

2. **Via the serve API (with `--hot-reload` enabled):**
   ```bash
   swamp extension install --server https://pod-url
   swamp serve reload --server https://pod-url
   ```
   The serve handler installs on that pod and pushes the lockfile.
   `serve reload` re-bundles the updated extensions. Without `--hot-reload` the
   reload step fails and the pod must be restarted. This covers only the pod
   behind that URL; other replicas still need their own restore (step 1).

When a pod logs "N pulled extension(s) on disk do not match the lockfile
version", the extension tree on disk is a different version from the pin, often
because the lockfile moved on and the pod did not reinstall. The same
`swamp extension install` restores the pinned version, followed by a serve
reload or restart as above. If the broken extension is the datastore's own, the
base cannot resolve and install refuses with `managed_config_unresolved`; the
startup warning then names `swamp extension pull <name>@<pin> --force` instead.

### Extension auto-reload via config poller

With `managedConfig`, serve builds the config poller whether or not it has a
sync service. Each poll pulls `config/` when a sync service exists, and
invalidates catalogs when the pull reports files changed or an unknown count
(`void`). A cycle skipped for a busy sync gate invalidates nothing. The poll then
hashes the config-tier lockfile and compares it with the last hash it acted on.
That baseline is seeded at boot, right after `pullManagedConfigAtBoot`, so the
registries' first load is not repeated. When the hash differs, the poller
advances the baseline and calls its reloader
(`createManagedConfigExtensionReloader`), which runs the boot restore
(`restorePinnedExtensions`) in its own turn on the extension mutation chain,
then `performServeReload`. The poller passes its stop signal, so shutdown aborts
a restore still downloading. A change that lands while the reload runs is
picked up on the next poll.

So a peer's `extension pull`, `update`, `rm` or version pin now reloads serve,
and so does a CLI extension write on the same host, or a handler's own write.
Only a lockfile change triggers it. Definition-only changes (behavior, vault or
workflow YAML edits) invalidate catalogs without reloading the registries.

The reloader reports `ok`, `failed` or `busy`. `busy` means another reload was
running, and serve's `Reload already in progress` response maps to it. A busy
reload stays pending and is retried on the next poll. A restore that fails makes
the result `failed` even when the reload itself succeeded, with the restore's
messages first, so the missing extension is fetched again on the next attempts;
a busy reload stays `busy`. A stop that lands during the restore skips the
reload and reports `busy`, so shutdown never waits on a re-bundle. A failed
reload is retried up to three times per lockfile version, then waits for the
next change, so a fetch that fails three times leaves the pod on what it has
until the next lockfile change or a restart. The
poller logs a failed reload's errors itself: as warnings on the first and last
attempt, and at debug level in between.

The reload re-bundles from the pod's own pulled root. Extension sources are not
pushed (they stay in each repo's pulled root until swamp-club#2612), so each pod
fetches a peer's new or upgraded extension from the registry before that reload
(swamp-club#5958). This is the only way a follower gets it without a restart: a
follower refuses `swamp serve reload`. A peer's `rm` unregisters the
removed extension's types on every pod at the next reload, and retires its
catalog rows on pods that still have them
(swamp-club#2742; see [serve §High
availability](../primitives/serve.md#high-availability)). Until swamp-club#2612,
`--hot-reload` is therefore needed for extension registration as well as for
trigger overrides and workflow reloading.
