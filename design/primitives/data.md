---
audience: maintainer, operator
last-verified: 2026-10-28 @ e7f38146
---

# Data

Data is what a method run produces. Every artifact is addressed by
`(type, modelId, name, version)` and never changes once written: a second write
to a name creates version 2 rather than rewriting version 1. A SQLite catalog
beside the files makes data queryable. Definitions are not data. They live
in `models/`, tracked in git, while data lives in the datastore (default
`.swamp/data/`) and is never committed.

Details live in two enablers: [data-query.md](../enablers/data-query.md) (queries
and the catalog) and [datastores.md](../enablers/datastores.md) (backends, sync,
namespaced paths, locking).

## Why

- **Immutable + versioned.** A `DataId` is a random UUID, not a content hash
  (`src/domain/data/data_id.ts`). The `(dataId, version)` pair is the stable
  identity, and a bare name resolves to `latest`. So workers can cache artifact
  bytes forever, `data.latest()` is a cheap pointer read, and workflow re-runs
  have a history to reconcile against
  ([remote-execution.md §Data semantics](../enablers/remote-execution.md#data-semantics)).
- **A catalog beside the files.** Content stays on disk; the catalog holds only
  metadata rows, so CEL predicates can be pushed down to SQL instead of walking
  the tree. It is
  local-only, not synced, and heals itself by backfilling from disk
  (`src/infrastructure/persistence/catalog_store.ts`).
- **Sensitive fields never land in data.** `sensitive` values are moved to a
  vault before serialisation and replaced with a vault expression. A redactor
  scrubs from the written bytes any secret already known from a `sensitive`
  argument or field (`src/domain/models/data_writer.ts`). A vault value that
  nothing marks `sensitive` is stored as written, with a warning
  ([vaults.md §Expression Security](vaults.md#expression-security)).

## The record

A data item is the `Data` entity (`src/domain/data/data.ts`) plus its bytes,
stored as `metadata.yaml` and validated by `DataMetadataSchema`
(`src/domain/data/data_metadata.ts`). Readers get a `DataRecord`
(`src/domain/data/data_record.ts`) from the mappers in
`src/domain/data/data_record_mapper.ts`.

| Field                    | Meaning                                                                                                                                      | Source                                                   |
| ------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------- |
| `type` / `modelId`       | Owning behavior type (directory-normalised) and definition UUID; part of the path, not of `metadata.yaml`                                    | `unified_data_repository.ts` `getDataNameDir`            |
| `name`                   | Instance name. No `..`, `/`, `\`, NUL; `latest` is reserved (any case). Writers check Windows portability: a forbidden character is refused on Windows and warned about elsewhere; a reserved device name or trailing dot/space only warns. A Windows v3 member skips materialising a name with a forbidden character or a bare device name another member committed, keeping it indexed | `data_metadata.ts`; `data.ts` `isReservedDataName`, `dataNamePortability` |
| `id`                     | UUID shared by every version of one name                                                                                                     | `data_id.ts`                                             |
| `version`                | Positive integer from 1, allocated by `mkdir` claim                                                                                          | `unified_data_repository.ts` `atomicAllocateVersionDir`  |
| `namespace`              | Which repo wrote it in a shared datastore; `""` in solo mode. Catalog column `namespace`, `ns` in CEL                                        | `namespace.ts`; `catalog_store.ts`                       |
| `contentType`            | MIME type; always `application/json` for resources                                                                                           | `data_writer.ts` `createResourceWriter`                  |
| `lifetime`               | `Nm/h/d/w/mo/y`, `ephemeral`, `infinite`, `job`, `workflow`; zero durations become `workflow`                                                | `data_metadata.ts` `LifetimeSchema`, `normalizeLifetime` |
| `garbageCollection`      | Keep N versions (integer) or versions younger than a duration                                                                                | `data_metadata.ts` `GarbageCollectionSchema`             |
| `streaming`              | Line-oriented file written incrementally                                                                                                     | `data_writer.ts` `writeLine`                             |
| `tags`                   | String map; must contain `type`. Writers add `specName`, `modelName` and `_swamp.kind`, plus `_swamp.display: hidden` for a `display: false` spec, which run summaries skip                                                       | `data_metadata.ts`; `data_writer.ts`                     |
| `ownerDefinition`        | `ownerType` (`model-method`, `workflow-step`, `manual`) + `ownerRef` (the behavior id); workflow provenance (below); legacy `definitionHash` | `data_metadata.ts` `OwnerDefinitionSchema`               |
| `size`, `checksum`       | Byte length and SHA-256 of `raw`                                                                                                             | `unified_data_repository.ts` `computeChecksum`           |
| `lifecycle`, `renamedTo` | `deleted` marks a tombstone; `renamedTo` makes it a forwarding tombstone                                                                     | `data.ts` `withDeletionMarker`, `withRenameMarker`       |

Workflow provenance is `workflowId`, `workflowRunId`, `workflowName`,
`jobName`, `stepName` and `source`. The optional `definitionHash` is kept only
for data already on disk.

**Kinds.** The writer sets the `type` tag: `resource` for JSON written through
`writeResource`, `file` for anything written through a `DataWriter`
(`data_writer.ts`). Other producers set their own value; reports write
`type: report` ([reports.md](../enablers/reports.md#data-persistence)).
`swamp data list --type` still accepts `log` and `data`, but no first-party
writer emits them; the old log type became `files` with `streaming: true`
([behaviors.md §Files](./behaviors.md#files)).

**Vary dimensions.** A definition or workflow step can declare `vary` on an
output spec (`src/domain/models/data_output_override.ts`). The runtime turns the
named inputs into a suffix (`src/domain/workflows/data_suffix.ts`
`coerceToSuffix`: a primitive's own text, an object's `key`, `name` or `id`,
otherwise the first 16 hex characters of a SHA-256 of the object's sorted-key
JSON), and the writer stores the instance as `{name}-{suffix}`
(`data_writer.ts`, `resolvedVarySuffix`; pure form `composeDataName` in
`src/domain/data/composite_name.ts`). There is no separate dimension column.
The suffix is also part of a sensitive field's generated vault key (below).

**`latest`.** Each name directory holds a plain-text `latest` file with the
current version number. Reads without a version use it (`getLatestVersion`,
falling back to a symlink for older layouts, then a directory scan). When the
catalog's `is_latest` row names a higher version whose metadata is on disk, the
read takes that version instead (`catalogLatestAbove`, format 2 only): a pull can leave the
marker behind a version the catalog holds, and a read that disagrees with
`data query` would refuse every write that expects what the query shows. The
next save moves the marker past it. Promoting a
version (`save`, `finalizeVersion`, deferred advance) only moves the marker
forward (`advanceLatestMarker`), so parallel writers that finish out of order
leave it on the highest version; delete, rename and GC set it explicitly. The
catalog mirrors it as `is_latest`: one row per `(namespace, type, modelId,
name)`, the highest promoted version. A second flag, `is_step_latest`, marks
each workflow step's latest version for `findBySpec`/`findByTag`;
`upsertNewVersion` (`catalog_store.ts`) maintains both by version order
([data-query.md §Step-aware versioning](../enablers/data-query.md#provenance-based-filtering)).

**Latest after a rebase** (swamp-club#4195). `latest` means the newest
observation, and it is always the highest live version. The two differ only
when a serve-mode checkout's offline work lands: its versions are renumbered
after everything committed meanwhile (versions follow commit order), but it may
have been observed earlier. The flush keeps them the same. An offline write
becomes latest only when it was observed more than 5 minutes after the current
latest. It is judged only against versions it could not have seen: ones that
landed after the work was queued and are not the same checkout's own offline
work. Otherwise the flush restates the current latest as a new, higher version
with the same content, tagged with the reserved `_swamp.restates` (the version
whose content it holds; a number, never a time), so readers, the catalog and
CEL keep "highest version is latest". A restatement competes with its source
version's observation time, so each later offline write of the same flush is
judged against that version too, and the restatement is repeated after each
one that leaves it latest: latest is right after every commit of the flush. Observation times come from the
serve-stamped commit time and the version's `createdAt` (the flush sets an
offline version's `createdAt` to the corrected time it ran), never from a tag.
See "Working offline" in
[datastores.md](../enablers/datastores.md#team-mode-the-clis-serve-upstream-datastore-rework-phase-5).

**`ModelOutput`, the run-level record.** Every method call also writes a
`ModelOutput` (`src/domain/models/model_output.ts`) with status
(`pending|running|succeeded|failed|cancelled`), timing, error, provenance
(`triggeredBy`, workflow/run/step, `definitionHash`, `bundleFingerprint`) and
`artifacts.dataArtifacts` (a list of `{dataId, name, version, tags}`). It is YAML
under `outputs/` (`src/infrastructure/persistence/yaml_output_repository.ts`),
read with
`swamp behavior output ...` or `swamp behavior output data <output_id>`
(`src/cli/commands/model_output_data.ts`). It points at data; it is not data.

## Writing data

Methods write through two `MethodContext` functions
(`src/domain/models/model.ts`), bound to the running behavior by
`src/domain/models/data_writer.ts`:

- `writeResource(specName, name, data, overrides?)` checks `data` against the
  spec's Zod schema (warns, does not throw), resolves tags and policy, moves
  sensitive fields to a vault, serialises JSON and calls `repo.save`.
- `createFileWriter(specName, name, overrides?)` returns a `DataWriter` with:
  `writeAll`/`writeText` (one-shot save), `writeLine` (append; each line is
  written at once, and the version is synced and published at `finalize`),
  `writeStream` (pipe a `ReadableStream`), and `getFilePath` + `finalize` (give
  a subprocess the real `raw` path, then seal the version).

Both reject undeclared spec names, empty names and the reserved name `latest`.

**Resource size.** `writeResource` measures the serialized bytes against the
repo's `resourceSize` policy (`resource_size_policy.ts`; `.swamp.yaml`
`resourceSize.warnBytes`, default 64 MiB, and an optional `maxBytes`). Past
`warnBytes` it logs one warning per item per writer on
`swamp.data.resource-size`, naming the writer, the resource and its size. Past
`maxBytes` it throws `ResourceTooLargeError` before any vault store or save.
The repository reads the policy from its own `.swamp.yaml` on first use
(`FileSystemUnifiedDataRepository.resolveResourceSizePolicy`). Only a
behavior's own writes apply it: the in-process executor and serve's data plane
pass `repoResourceSizePolicy(repo)` to `createResourceWriter`, and every other
writer (serve's ledgers, grants, access tokens) keeps the default policy, so a
repo's `maxBytes` never refuses swamp's own records. The data plane also
refuses a resource body whose `Content-Length` is past `maxBytes` before
parsing it. The check stops an item being persisted; it does not bound memory,
as the payload is already in memory when it runs.

**One write, in order** (`unified_data_repository.ts` `save`):

1. Tell the sync layer the name directory is dirty.
2. Check the existing owner matches (`OwnershipValidationError` otherwise).
3. Claim the next version directory with `mkdir`, retrying up to 100 times on
   `AlreadyExists`. Missing directories above it are created one level at a
   time; on v2 the parent of each one created is synced.
4. Write `metadata.yaml` and `raw` via atomic temp-file rename. On v2 both are
   synced before their rename, then the version directory, then the data-name
   and model directories that reach it.
5. Rewrite the `latest` marker (on v2 synced, then its directory).
6. Upsert the catalog row.

Streaming writers split this into `allocateVersion` (claim the directory, return
the path, and say whether the writer must sync what it streams) and
`finalizeVersion` (checksum, metadata, marker, catalog). `writeStream` syncs its
own handle before closing it; content from `writeLine` or a `getFilePath`
subprocess is synced by `finalizeVersion` (`contentSynced: false`).

**Durable** means two things here (swamp-club#4017):

- **It survives a process or worker crash.** Every write lands when its `await`
  returns, in every format, so a method that writes and then throws keeps its
  writes. On v3 the commit that other checkouts read comes later, at the
  command's end or a checkpoint; if the process is killed first, the next
  command in the checkout commits the versions it had finished writing
  ([remote-execution.md](../enablers/remote-execution.md#writes-are-immediately-durable-not-staged)).
- **It survives a power cut.** A version's content, and the directory entries
  that reach it, are on disk before anything publishes it: the `latest` marker
  moving to it, a non-pending catalog row, or a settled one. On v2 the
  repository syncs them first, as above, when the datastore's `durable` setting
  is on; it is off by default
  ([datastores.md](../enablers/datastores.md#filesystem)). A failed sync fails
  the write before it is published, except the last one, of the moved marker's
  directory, after which the catalog row is still written so the two agree. On
  v3 the commit is durable and replay rewrites the checkout (swamp-club#3617);
  a version the checkout's datastore filter keeps local is never committed, so
  the repository syncs it as on v2 (swamp-club#4019). On macOS the default
  datastore orders these writes with `F_BARRIERFSYNC` rather than flushing
  the drive cache (swamp-club#4032): the content still reaches the disk
  before what publishes it, but the newest versions may not survive a power
  cut ([datastores.md](../enablers/datastores.md#filesystem)). Without the syncs,
  ext4's delayed allocation can keep the renames, the marker and the catalog
  row across a power cut but lose the bytes, leaving empty `raw` and
  `metadata.yaml` published as latest (swamp-club#3955).

The exception is a version whose path a file writer handed out with
`getFilePath` and never finalised: it holds content but no metadata, so no later write or commit ever
claims it, and a failed method rolls it back (`rollbackVersions`) rather than
leave it in its checkout alone (`in_process_executor.ts`, swamp-club#3736).

**`rollbackOnFailure`.** A method definition can opt into all-or-nothing writes.
Writers then use `saveDeferred` / `finalizeVersionDeferred`: version directory
and metadata are written, but the `latest` marker is untouched and the catalog
row has `is_latest=0`. On success `advanceLatestMarkers` flips them; on failure
`rollbackVersions` removes the directories and rows
(`unified_data_repository.ts`; [behaviors.md §Write
Atomicity](./behaviors.md#write-atomicity-rollbackonfailure)).
In a workflow step the writers reach the composite repository, which routes a
deferred write by lifetime as it does `save`, remembers which store issued each
unsettled version, and settles each receipt in that store. Promotion runs
persistent first, then ephemeral; it is ordered, not atomic across the two
stores. Rollback attempts both stores even when one fails
(`composite_data_repository.ts`).

**Tags** are resolved in a fixed order (`data_writer.ts`): the `type`
auto-tag, the definition's `tags`, the spec's default tags, per-call
`overrides.tags`, the `specName` auto-tag, then workflow step tag overrides
(which also feed `ownerDefinition.workflowRunId` etc.). Next come runtime tags
from `--tag KEY=VALUE` on `swamp behavior run` / `swamp workflow run`
(`src/cli/commands/model_method_run.ts`, `workflow_run.ts`). Last is the
definition-level `dataOutputOverrides` for that spec: lifetime, GC, tags, vary,
vault name (`data_output_override.ts`). After every source, each writer stamps
`_swamp.kind` (`resource` or `file`, `RECORD_KIND_TAG`) and the `modelName`
auto-tag, and the resource writer adds `_swamp.sensitiveFields` when it vaults a
field.

`modelName` is a writer-stamped key (`WRITER_STAMPED_TAG_KEYS` in `data.ts`):
the catalog's `model_name`, `data query` and serve's authorization of data whose
definition is gone all name the data by it, so only the writer sets it
(swamp-club#5135). Unlike a reserved key, a user source that sets it is not
refused: configurations that set it kept running when it became stamped. The
value is dropped from the data, and the source keeps its own tag (a workflow's
or definition's tags still apply to it for grants and search). The drop is
warned, naming the key and source and never the value
(`stampedRunTagNotices`): `behavior validate` warns on the definition's tags and
spec defaults, `workflow validate` on the workflow's tags and each step's data
output overrides, and a run emits a `stamped_tag_ignored` event once per source
per method run (`stampedTagWarningsOnce` shares it between a method's resource
and file writers), so a workflow-level source warns once per writing step. A write
through serve's data plane is stamped but not warned, as the data plane passes
no event sink. A writer with no definition name (swamp's own control-plane
records) stamps no `modelName`.

Tag keys under the `_swamp.` prefix are reserved for swamp. Readers trust them
as swamp's own: `_swamp.sensitiveFields` chooses which fields resolve vault
references, so the vaulting step must be the only way one reaches a record
(swamp-club#3635), and `_swamp.kind` tells readers which writer made a record
(swamp-club#3684). The `specName` key is reserved too (`RESERVED_TAG_KEYS`): the
writers set it, and readers find a record's spec by it. A reserved key from any
user source is refused, never dropped, and as early as the source is known:

- `behavior validate` fails its Tags check on the definition's tags and the
  type's spec defaults. `workflow validate` fails on the workflow's tags, each
  step's data output overrides, the stored definition each step names, the
  spec defaults of each step's type, and, recursively, each nested workflow a
  step runs.
- A workflow run and a resume refuse `--tag`, the workflow's tags, every step's
  data output overrides, the stored definition each step names (its
  `modelIdOrName`, or the `modelName` a direct type execution adopts) and each
  nested workflow's, before any step runs (`reservedWorkflowRunTag` in
  `src/domain/workflows/reserved_workflow_tags.ts`). With `--last-evaluated`
  the cached steps are checked as well. A later step's tag cannot fail the run
  after earlier steps' side effects. Names written as expressions, and spec
  defaults, are left to the method run's own refusal.
- `DefaultMethodExecutionService.executeWorkflow` refuses every source known
  before the method runs (definition, spec defaults, workflow tags, `--tag`,
  data output overrides), which also covers steps named by an expression.
- The writers refuse every source again on each write, including the method's
  own `overrides.tags`.

The refusal is `reservedRunTagRefusal` and `reservedTagRefusal` in
`data_writer.ts` (`assertNoReservedRunTags` and `assertNoReservedTags` throw
them); `RESERVED_TAG_PREFIX`, `RESERVED_TAG_KEYS` and `isReservedTagKey` are in
`data.ts`.
`integration/reserved_tag_rules_test.ts` pins the files that may spell a
reserved key.

**Sensitive fields.** For a resource spec with `{ sensitive: true }` fields or
`sensitiveOutput: true`, `processSensitiveResourceData` stores each value in a
vault and replaces it in the payload with
`${{ vault.get('<vault>', '<key>') }}`. Marked fields are found wherever they
sit: nested objects, array elements, record values and union members. The key
is `field.vaultKey` or the derived `type/modelId/method/spec/instance/field.path`,
where `instance` is the data name plus any vary suffix in its key form: kept as
written when it is at most 32 lowercase letters, digits and `-`, hashed
otherwise ([vaults.md §Vault Key Naming](./vaults.md#vault-key-naming)). A field
inside an array element or record value gets a key per element, named there
too. The vault is
`field.vaultName ?? spec.vaultName ?? default vault ?? first user vault`. The
default vault is the one `defaultVault` in `.swamp.yaml` names, when it is
registered. The first user vault is the first in load order: vault configs are
read from `vaults/<type>/<id>.yaml` sorted by path segment, so by vault type,
then id (the order of `swamp vault list`), not by creation order. That order
changed in swamp-club#3067, which replaced filesystem listing order with the
sort, so a repo with several vaults sets `defaultVault`; `swamp doctor vaults`
warns when one does not (swamp-club#3805).
`modelRequiresVault()` (`data_writer.ts`) tells callers up front whether a
behavior has such a spec. With no vault configured, the write fails rather than
saving the secret. The whole serialised payload then passes through the
run's `SecretRedactor`, which masks the values marked secret
(`src/domain/secrets/secret_redactor.ts`), except the vault references just
written: a derived key embeds the instance name, which can hold a value
resolved from a vault, and masking it would point the reference at a key the
vault does not hold (swamp-club#3585). On read, `resolveVaultRefsInData`
expands the references and registers the values with the redactor
(`data_writer.ts`, `data_record_mapper.ts`).

**Masking files.** What a method writes through `createFileWriter` is masked
with the same rules just before it is saved (`file_masking.ts`,
`stored_file_masking.ts`), whichever writer method it uses. A file it never
finalizes is masked when the method ends, or removed if that fails. With
`rollbackOnFailure` the method fails instead, as that version would become the
latest.

- Only UTF-8 text without a zero byte is masked. Any other file stays as it is,
  with a warning when it holds a marked value of 8 or more characters.
- In JSON text of up to 16 MiB, values are masked as in a record and the layout
  stays. A line of a JSON Lines file is plain text.
- Larger files are masked in pieces (`piece_masker.ts`). When more than 16 MiB
  would have to be held back for one value, the rest of the file becomes `***`.
- The masked text goes to a temporary file that replaces the first one. Its own
  size and checksum are recorded.
- A file that cannot be checked is not saved.
- `maskSecrets: false` on the file spec keeps marked values. Every save that
  masks or keeps one raises `vault_value_stored_warning`.
- A log stored as a content reference is left out, as a short value could match
  inside its checksum.

Not covered: values in compressed, encrypted or base64 content, and the
unmasked text on disk while the method still writes.

**Deletion by a method.** When a `delete`-kind method succeeds,
`method_execution_service.ts` writes a tombstone version (`lifecycle: deleted`)
for every declared resource: the last known attributes plus `deletedAt` /
`deletedByMethod`. A definition may hold several resources, so a method can say
which is gone: `writeResource(..., { lifecycle: "deleted" })` makes the record
it writes the tombstone, over the last known attributes without their secrets,
and then nothing else is marked. The stored version
decides that, not the handle, because a worker's handle does not carry the
lifecycle. `data.latest()` still returns the final state, which keeps
workflow re-runs idempotent, and `data query` returns the tombstone as the
name's latest record — on a rebuilt catalog too (see
[data-query.md](../enablers/data-query.md#population-strategy)). Filter it out
with the catalog's `lifecycle` column: `lifecycle == "active"` is a
metadata-only predicate for `data query`, `data.query()` and
`data search --lifecycle` (swamp-club#3706). `context.deleteResource(name)` is
the hard form and removes every version.

## Reading data

- **CEL**: `data.latest("model", "name")`, `data.version(...)`,
  `data.query('<predicate>')` and related functions all return `DataRecord`.
  `attributes` is the parsed JSON for resources. `content` is the parsed object
  for `application/json`, and the raw text for other text types (`text/*`,
  `application/yaml`, `application/x-yaml`; `content_type.ts`,
  `data_record_mapper.ts` `parseContent`). Behavior names may be qualified as
  `ns:model`, or `*:model` for every namespace, except in `data.findByTag`,
  which always reads the caller's own namespace
  ([data-query.md](../enablers/data-query.md)).
- **In a method**: `context.readModelData(modelName, specName?)`,
  `context.readResource(instanceName, version?)` (the behavior's own resource,
  with vault references resolved) and `context.queryData(predicate, select?)`
  (`model.ts`). `DataAccessService` backs them
  (`src/domain/data/data_access_service.ts`). With a catalog, it scopes the
  predicate to the caller's namespace unless the name has one. The `modelName`
  tag records the name at write time, so for an own-namespace name it also reads
  the resolved definition's data by type and id, and data written before the
  instance was renamed is still returned (swamp-club#3011). A behavior reading
  its own name uses its own identity, with no definition lookup. The CEL
  accessors `data.latest()`, `data.version()`, `data.listVersions()` and
  `data.findBySpec()` read by identity the same way (swamp-club#3029; see
  [expressions.md](../enablers/expressions.md)). Without a catalog, it walks the
  filesystem, and if the definition's UUID changed it finds data written under
  the old UUID: first by `modelName` tag, then, only when the type has a single
  definition, by that definition. This "orphan recovery" is a read-time
  convenience, never a delete.
- **Lookup by spec in a method**: `context.findResource({ modelType, spec,
  name })` returns the latest record of one spec under one data name in every
  instance of a type, unscoped like `queryData`, with `namespace` on each entry
  (`src/domain/data/resource_lookup.ts`). The spec is required so a later spec
  written under the same name never matches, and only resource rows that are
  not deletion markers match, so a deleted instance is no owner. Records of the caller's own type
  are checked against the spec's schema, ignoring vault references at sensitive
  places; one that fails is returned in `invalid`, never thrown, since the
  writer only warns on a mismatch. The in-process executor binds it to
  `DataQueryService`, and a worker to the `queryData` data-plane call.
- **Large resources in a method**: `context.readResourcePaths(name, paths,
  { version? })` and `context.iterateResource(name, path, { version? })` read a
  resource's stored bytes as a stream (`repo.stream`; on a worker
  `DataPlaneClient.streamArtifact`, which never fills the artifact cache), so memory
  follows what is read, not the resource's size. `src/domain/data/json_stream/`
  holds the incremental tokenizer, `ContentProjection` (the places a read
  keeps) and `ResourcePath`, whose grammar is `a.b[0].c`, `history[*].id` and
  `["dotted.key"]`; an index and a key of the same digits name the same member,
  as a sensitive dot path does. `readResourcePaths` returns the pruned object: unnamed
  members are absent, unkept array elements are holes so kept ones keep their
  indexes, and a scalar where a path reaches deeper is dropped. A path that
  reaches into a sensitive place keeps the whole place, since a vaulted place is
  stored as reference text; under `sensitiveOutput` (`*`) that is the whole
  top-level key, so such a resource saves little. `iterateResource` yields the
  array's elements one at a time and resolves a sensitive place inside an
  element per element; a place that encloses the array, or `*`, is refused.
  A missing resource or path yields nothing. The path read is its own method,
  not an option of `readResource`: releases before it take any second argument
  as a version unchecked and read an options object as a missing resource, so
  an extension detects support by the method's presence, and `readResource`
  refuses an object. The test context in
  `packages/testing` mirrors the path grammar in `_resource_paths.ts`, and
  `testing_projection_contract_test.ts` keeps the two copies agreeing.
- **CLI**: `swamp data query '<predicate>' [--select] [--limit]` is the read
  path, e.g. `model("<m>") && name == "<n>"` with `--select content` for
  one item's content, or `workflowRunId`, `jobName` and `stepName` to pick one
  step's output in a run. `swamp data get <model> <name> [--version N]
  [--no-content]` and its `--workflow <name> [--run <id>]` form
  (`src/domain/data/workflow_data_service.ts`) are **deprecated**: they still
  return the item, with a deprecation warning and a `replacementQuery` naming
  the equivalent `data query` command
  (`src/domain/data/data_query_command.ts`). The `--workflow` form takes the
  highest-versioned match (the first step on a tie) when several steps wrote
  the name (swamp-club#2948) and warns
  with the other matches. A run id selects a workflow's run, so `data get` and
  `data list` refuse one given with a behavior, and serve's `data.get` and
  `data.list` do too (`src/libswamp/data/run_selector.ts`). `data get`,
  serve's `data.get` and
  `swamp behavior output data` return content without loss: text when the
  stored bytes are valid UTF-8 (less a leading byte-order mark), otherwise
  base64, with a `contentEncoding` of `utf-8` or `base64` saying which
  (`content_encoding.ts` `encodeContent`). Also `swamp data list` (grouped by
  type), `swamp data versions` and `swamp data search`
  (`src/cli/commands/data_*.ts`). `search` takes free text plus `--type`,
  `--lifetime`, `--owner-type`, `--workflow`, `--behavior`, `--content-type`,
  `--since`, `--output`, `--run`, `--tag KEY=VALUE`, `--streaming`, `--limit`.
  `--behavior-type <type>` on `get`, `list`, `versions`, `delete` and
  `rename` (`modelType` on serve's matching requests) confines the name, id
  and recorded-owner lookups to that type, for a name behaviors of several
  types share (a federation hub's `swamp/serve-member` and `swamp/serve-share`
  per member). The type the definition file declares is the one authorized and
  acted on, whatever spelling was sent. Without a type, a name that live
  behaviors of other types also hold data under is refused, naming the types
  the caller may read; one the caller may not read never makes a name
  ambiguous. Other owners are found through the catalog, not by walking every
  definition, so a same-named behavior with no data is not counted, nor one
  whose data was all recorded under an earlier name (`resolveDataOwner` in
  `src/libswamp/data/recorded_owner.ts`). `delete` and
  `rename` resolve the owner this way once, without the recorded-owner
  fallback, and hand the service its id, name and type. Serve resolves the
  owner itself and hands libswamp the type it resolved, so a request by id
  reads exactly that owner and is never ambiguous; only a request that named
  the behavior without a type is checked. A serve without the
  `data-model-type` capability would drop the type, so `delete` and `rename`
  with `--behavior-type --server` check for it before writing.
  `--behavior` on `get`, `list`, `versions`, `delete`, `rename` and `search`
  has `--model` as its alias, and `--owner-type behavior-method` means
  `model-method`, the owner type data records keep storing (swamp-club#3410).
  Only `search` and `query` read the catalog. `get`, `list` and `versions` use
  the filesystem repository (`src/libswamp/data/{get,list,versions}.ts`). Every
  `swamp data` subcommand accepts `--server` to run against a serve instance.

**Load guard.** The paths that decode stored data content into memory
(`fromRow`, `fromData` and `fromResourceHandle` in `data_record_mapper.ts`, CEL
`model.<name>.resource` in `model_resolver.ts`, `readResource`, the workflow
step output reader, typed step results, `data get`, `behavior output data`,
`behavior output logs`, report get, and in `DataQueryService` the `--select content` projection and the
hydration of another namespace's content) first ask the repository's
`ResourceLoadGuard` (`resource_load_guard.ts`) whether the item fits: it refuses
when the heap in use plus three times the item's size (one copy decoded, one to
two parsed) would pass V8's heap limit. It checks the recorded `size` before
reading, and the byte length after reading when the size is unrecorded; the raw
bytes live outside the V8 heap. After the read, content the path will parse as
JSON is also priced by its structure (`assertParsable`, `parseRefusalFor`): the
bytes plus V8's cost of what the parse builds, counted in one pass, with a tenth
added for measurement noise, and the larger of that and the three-times estimate
decides. The pass prices each object (as a dictionary, per member, once it is
wider than V8 keeps in fast mode), array and array element; each value string of
more than 10 bytes in the JSON text, which V8 never shares, at its length in
UTF-16 units, doubled for a string holding a character past Latin-1, which V8
holds at two bytes each (the decoded text then too); distinct keys and distinct
short values once each, at the average length of the distinct ones, counted
exactly up to 4096 and past that by linear counting over a bitmap off the V8
heap, sized to the content and allocated only then, so repeated keys and values
add nothing beyond their slots; and each fraction or wide integer in an object
field, or in an array that also holds a non-number, as its own heap number.
Escapes count as their bytes, which errs high. JSON dense in small objects or
arrays, or in unique keys or strings, which parses to many times its size, is
then refused rather than aborting V8. Only what `JSON.parse` can build is
priced: content that does not start with an object or array costs nothing, the
scan ends with the first top-level value, since the parse fails on whatever
follows it, so NDJSON or log text is not charged for every brace in it, and
containers still open at the end are priced as if they closed there. Braces and
commas inside strings cost only the string's length. The costs are measured on
the Deno and V8 build swamp ships and would need re-measuring if V8 changed its
layouts. Items under 64 MiB are never refused or scanned.
`readResourcePaths` and `iterateResource` never build the whole item, so its
size does not refuse them: they are the way to read a resource a whole read
refuses. What they keep is checked instead, as it grows (`BuildWatch`,
`assertRoomToBuild`): once the value being built passes 64 MiB, the read stops
unless the heap in use leaves room for twice the latest growth and
`BUILD_HEADROOM_BYTES`, since V8 aborts well below the limit it reports. A long
string is checked as its bytes arrive, and each iterated element is a build of
its own. A refusal is
`ResourceTooLargeToLoadError`, a user error naming the item and its size and
pointing at `swamp data query ... --sort size:desc`, so a run ends with a
diagnosis instead of a V8 abort. The heap figures go to the log only, as serve
relays the error to remote callers. `refusalFor` also refuses an item past
`maxDecodableBytes` (V8's maximum string length; `TextDecoder` refuses more
bytes than that) and returns the refusal rather than throwing it. A read that
holds several items at once passes the bytes it already holds (`heldBytes`) to
`refusalFor` and `parseRefusalFor`: they count toward the 64 MiB floor but not
the heap estimate, which already sees them in the heap in use. The
`--select content` projection holds every body of a page until it is written, so
it passes its running total, and a page of items each under the floor is refused
by name once the heap runs short. `encodeLoadableContent` (`content_encoding.ts`) is the guarded form of
`encodeContent` that the projection and `data get` share: it also refuses a body
whose UTF-8 text or base64 form would pass the maximum string length.
`behavior output logs` splits each log into lines, so `splitRefusalFor` prices
the bytes plus a cost per line (`SPLIT_LINE_BYTES`, counted from the raw bytes),
and applies the 64 MiB floor to that estimate, so a log of short lines under the
floor is still priced. The earlier logs, with their line cost, are its
`heldBytes`. With `--tail N` it splits nothing: it decodes one log at a time,
keeps at most N last lines, prices only those, and counts as held the logs whose
lines it still keeps, since a kept line is a slice that pins its whole decoded
log; a tail under one reads every line, and a fractional one its whole part. The
interactive `data search` preview reads only the first 64 KiB of a body through
`getContentPrefix`, which hydrates the body and checks its path the way
`getContent` does, so it never holds the whole body or needs the guard, and it
says when it is truncated. A refusal's message carries optional detail that its
stored marker does not: the bytes the read already holds, a remedy the caller
supplies, or the base64 length that passed the text limit. A query's page
remedy is a `pageRemedy` option that only `dataQuery` (the CLI command and
serve's `data.query`, which take a limit) sets, to a smaller `--limit`; CEL
`data.query` and worker reads have no limit, so their page refusals advise
reading fewer items. `behavior output logs` names `--tail`, or a smaller one,
for a refused log; with nothing held, only when the per-line cost tipped the
refusal, since a tail pays the decode too. The step-end record
(`fromResourceHandle`) and the workflow step output reader use it, so a step's
resource too large to load is marked on its record and refused where an
expression reads it, never decoded into empty attributes; the `delete` method
warns and writes its deletion marker without the last known state. A query
records a refusal against its row, as it does a binary-content violation, and
raises it only if the caller's `include` accepts that row; a row the caller may
not read is dropped without being named.

## Versioning and lifecycle

Versions only grow; `save` never overwrites. A name's `latest` moves forward on
write, and back only when the current latest is deleted or collected (`delete`
and `collectGarbage` recompute it from the remaining directories). A rebased
offline write keeps this: when it must not become latest, the current latest is
restated above it ("Latest after a rebase" above), and a restatement does not
count toward a keep-last-N cap: walking down from the highest version, every
version is kept until N observations are kept, and everything below the N-th
observation goes, restatements included (`keep_last_versions.ts`). So with N of
1 or more the highest version is never collected, and a rebased write is not
collected just because restatements sit above it. A count or duration policy
also never collects a version a read by spec returns: for each spec of the name,
its newest version with no deletion or rename marker above it. These are kept on
top of the N observations, so a name k specs write holds at most N + k − 1, and
the write-time cap counts the spec of the version being written. Protection is
per spec, not per step: a per-step read (`latestPerStep`) can still lose an
older version of a spec that is newest for one step. The spec and
marker come from each version's metadata on disk. The repo-wide data retention
cutoff (`deleteDataOlderThan`) gives no such protection: it is an age policy, and
an aged version goes whatever its spec. These remove versions:

| Mechanism                       | Removes                                                                                                                                                | Source                                                                         |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------ |
| Write-time cap (`autoGc: true`) | On each save, and when a deferred write is promoted, versions beyond an **integer** `garbageCollection` cap — for direct runs and workflow steps alike | `unified_data_repository.ts` `pruneExcessVersions`; `.swamp.yaml` `autoGc`     |
| Post-run GC (`autoGc: true`)    | After each `behavior run`: the behavior's `collectGarbage` plus lifetime expiry of its names                                                           | `src/libswamp/models/run.ts`; `src/libswamp/data/gc.ts` `autoGc`               |
| `swamp data gc`                 | Phase 1: each spec of a name whose `lifetime` expired, the whole name once no spec is left. Phase 2: per-name version GC                              | `src/domain/data/data_lifecycle_service.ts` `deleteExpiredData`                |
| `swamp data delete`             | One version, one name, `--prefix` many names, or `--all` for a behavior                                                                                | `src/domain/data/data_delete_service.ts`; `src/libswamp/data/delete.ts`        |
| `swamp data prune`              | Every name under a `(type, modelId)` whose definition no longer resolves                                                                               | `data_lifecycle_service.ts` `deleteOrphanedData`; `src/libswamp/data/prune.ts` |
| `swamp run gc`                  | Old `outputs/` and `workflow-runs/` records and their run snapshots; never `data/`                                                                     | `src/domain/data/run_lifecycle_service.ts`                                     |
| Declared limits (serve retention) | Hourly in serve, automatic or not (`.swamp.yaml` `garbageCollection.versionLimits: false` turns it off): versions beyond each name's count or duration, in bounded batches | `unified_data_repository.ts` `collectDeclaredGarbageBatch`; `src/libswamp/retention/` |
| Retention (`garbageCollection.data`) | Every version older than the cutoff, the latest included, except built-in access/serve types and names with an unpromoted write | `data_lifecycle_service.ts` `deleteDataOlderThan`; `src/libswamp/retention/`   |

Post-run GC applies both count and duration caps; its failures warn and never
fail the run. `swamp data gc` phase 2 collects by count or duration.
`swamp data delete` confirms unless `--force`/`--yes`; `--dry-run` previews
`--prefix`/`--all`. `swamp run gc` uses `.swamp.yaml` `garbageCollection`,
otherwise 30 days each. `.swamp.yaml` `garbageCollection.data` (opt-in: never
from the shared `retention`) is a repository-wide maximum age on top of each spec's own
policy: `swamp data gc` applies it first, and with `automatic: true` serve
and the CLI apply it hourly (see [repo.md](../surfaces/repo.md#retention)).
It ignores a spec's `lifetime: infinite` and count caps, deletes a name whose
latest version is older than the cutoff, and skips tombstones only in the
lifetime phase, not here. Before emptying a name it raises the name's
version floor (`<name>..version-floor` beside its directory), so a later
write never reuses its numbers; on v3 the partition's high-water mark does
that (see [repo.md](../surfaces/repo.md#retention)).

Expiry rules (`calculateExpiration`, `isExpired`): duration lifetimes expire
at `createdAt + duration`; `infinite` never; `workflow` and `job` when the
owning workflow run record is gone; `ephemeral` never reaches the persistent
store. Lifetime expiry (phase 1, `data_lifecycle_service.ts`) skips tombstones
(`lifecycle: deleted`), so a deleted resource's final state stays until it is
explicitly removed. It looks past the latest version when that version has
expired, or when the repository's `olderSpecLatestVersions` (the catalog's
spec-latest rows below a name's latest, one read per model) nominates an older
spec's newest version that, read from disk, has expired. Then each spec of the
name is judged by its own newest version above the newest marker, the version a
read by spec returns (`spec_lifetime_expiry.ts`); the catalog only nominates,
and every decision is made from versions read from disk. Every version of an
expired spec goes; the name goes whole only when no spec is left unexpired, so
a name one spec writes expires by its latest. Untagged versions count as one
group, judged only once the latest has expired: the catalog never nominates
them, so under a live latest they are left to version GC. A partial expiry's
entry names the expired specs in `specNames`, empty when only versions written
without a spec expired. After a partial expiry that deletes the latest, the
newest version of a live spec becomes the name's latest, and the version floor
is raised first so a later write never reuses a deleted number. A name with an
in-flight deferred write is left for a later pass. Phase 2 `collectGarbage`
still prunes older versions under a tombstoned name.

What each removal keeps:

- **Per-version delete** drops the directory and its catalog row, then repoints
  `latest` and re-upserts the remaining latest row. Deleting the last version
  removes the name directory and all its rows.
- **Whole-name delete, gc and prune** remove the name subtree and its catalog
  rows. No tombstone is written, and `ModelOutput` records that reference the
  artifact are left dangling.
- **`removeLatestMarker`** is a soft delete. Version directories stay on disk,
  but the marker and catalog rows go, so `latest` reads no longer see the name.
  The serve `deleteData` capability uses it with `removeLatestMarkerOnly`
  (`src/serve/capability_service.ts`).
- **`swamp data rename`** copies the latest version to the new name and writes
  a forwarding tombstone (`renamedTo`) under the old one. `findByName` follows
  the forward for reads without a version
  (`src/domain/data/data_rename_service.ts`, `unified_data_repository.ts`),
  and so does a latest-only `data query` with an exact `name == "<old>"` term,
  through the catalog's rename forwards
  ([data-query.md](../enablers/data-query.md#rename-forwards)). A name whose
  latest version is such a tombstone is refused, naming the name its data has
  now, so a tombstone always carries the name it is stored under. Stores an
  older swamp let rename a name twice are found and repaired as
  [datastores.md](../enablers/datastores.md#what-a-second-rename-left-behind)
  describes.

`gc`, `prune` and `delete` take the global datastore lock. On a remote
datastore they push their deletions in the same sync. `gc --dry-run` and
`prune --dry-run` use the read-only path with no lock
(`src/cli/commands/data_gc.ts`, `data_prune.ts`;
[datastores.md](../enablers/datastores.md#orphaned-data-reclamation-swamp-data-prune)).

## Where it lives

Datastore-tier layout, default root `.swamp/`. `SWAMP_SUBDIRS` also names
`definitions`, `definitions-evaluated`, `workflows`, `workflows-evaluated`,
`vault`, `secrets`, `telemetry`, `logs`, `files`, `bundles`, `vault-bundles`,
`datastore-bundles`, `report-bundles`, `auto-definitions`, `audit`,
`pulled-extensions/*` and the legacy `inputs`, `inputs-evaluated`, `resources`
(`src/infrastructure/persistence/paths.ts`;
[repo.md §Directory Structure](../surfaces/repo.md#directory-structure)):

```
data/{normalized-type}/{model-id}/{data-name}/
  1/raw                  content bytes
  1/metadata.yaml        DataMetadata
  2/...
  latest                 text file: "2"
data/_catalog.db         SQLite catalog (local tier only)
outputs/{normalized-type}/{method}/{definition-id}-{timestamp}.yaml
workflow-runs/{workflow-id}/workflow-run-{run-id}.yaml
```

- **Catalog.** `catalogDbPath` alone defines the path
  (`src/infrastructure/persistence/repository_factory.ts`): `_catalog.db` in
  the local `data/` directory, so a shared datastore never carries it. On
  open, a `CATALOG_SCHEMA_VERSION` mismatch, or a table that is missing or
  lacks a column in `CATALOG_COLUMNS`, drops the table, clears the `populated`
  flag and advances the generation; the next query refills it from disk
  (`catalog_store.ts` `migrateIfNeeded`). Every write path keeps one
  `is_latest=1` row per name and one `is_step_latest=1` row per
  `(name, step_name)` via `upsertNewVersion` ([`latest`](#the-record)).
  Every removal recomputes both flags for the name's remaining promoted rows
  in the same transaction (`removeVersion`, `bulkRemoveVersions`).
- **Datastores and sync.** The repository writes wherever the
  `DatastorePathResolver` points. A remote backend (S3 extension) gets a
  `markDirty` hook on its changes, is pulled when a write command starts, and is
  pushed when it flushes. The `twoPhaseSync` capability lets an extension opt
  into splitting the push into `preparePush` / `commitPush`
  (`src/cli/repo_context.ts` `flushTwoPhasePush`;
  [datastores.md](../enablers/datastores.md#two-phase-sync)). Definitions are
  never in the datastore.
- **Namespaces.** In a shared datastore each repo gets a slug
  (`swamp datastore namespace set <slug>`). The slug matches
  `/^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/`, is at most 64 chars and has no trailing
  `-` (`src/domain/data/namespace.ts`). `swamp datastore namespace list` shows
  the registered slugs. The resolver prefixes the datastore tier as
  `{base}/{namespace}/data/...`, and the repository stamps every catalog row
  with the same namespace (`namespaceFromResolver` keeps them in step). Other
  namespaces become queryable by pulling their catalog exports
  (`swamp datastore catalog pull`).
- **Ephemeral store.** `lifetime: ephemeral` data goes to an
  `InMemoryUnifiedDataRepository` with a `:memory:` catalog. A
  `CompositeUnifiedDataRepository` wraps it with the persistent repository,
  routes writes by lifetime and reads ephemeral first
  (`src/infrastructure/persistence/in_memory_data_repository.ts`,
  `src/domain/data/composite_data_repository.ts`). One store exists per
  workflow run or standalone method run, disposed in `finally`. It is capped at
  `DEFAULT_EPHEMERAL_MAX_BYTES` (512 MB; override with the
  `SWAMP_EPHEMERAL_BUDGET` env var) and throws `EphemeralBudgetExceededError`
  past that
  (`src/infrastructure/persistence/ephemeral_store.ts`;
  [data-query.md §Ephemeral Data](../enablers/data-query.md#ephemeral-data)).
  Standalone CLI and serve method runs also supply the catalog to their run
  dependencies, so they use the same in-memory route as workflow steps. A new
  ephemeral write does not advance or replace an older persistent version of
  the same name. Publication receipts include only durable writes. Built-in
  summaries label ephemeral outputs and omit post-run retrieval commands
  ([reports.md](../enablers/reports.md#output-availability-in-built-in-summaries)).
- **Remote data plane.** Workers have no datastore configuration. Large byte
  traffic goes over HTTP to the orchestrator (`src/serve/data_plane.ts`).
  Reads use `GET /data/{type}/{modelId}/{dataName}/{version}`. Writes use
  `POST /data/resource`, `DELETE /data/resource` and the `/data/writers/...`
  routes for file writers (open, per-line append, streamed content, finalize).
  Every read and write is authorised against the worker's active dispatch: a
  read is held to the dispatch's behavior type, and a write uses the same
  `createResourceWriter` / `createFileWriterFactory` as a local run, on the
  dispatch's own composite repository. So ephemeral data and tags behave the
  same as locally. The worker client caches
  artifact bytes by `(dataId, version)` (`src/worker/data_plane_client.ts`).
  `latest` resolution, `queryData` and `deleteData` are control-plane
  capabilities (`src/serve/capability_service.ts`). See
  [remote-execution.md](../enablers/remote-execution.md#data-plane-two-transports).

## Invariants

- A `(type, modelId, name, version)` directory is written once and never
  changed; new content is a new version. `raw` and `metadata.yaml` are written
  via atomic rename.
- Version numbers are allocated by `mkdir`, so two concurrent writers to one
  name get different versions. On v3 allocation starts above the name's
  partition high-water mark, so a number is never given to new content once
  a version used it, even after the name was emptied (swamp-club#3532).
- Exactly one `latest` per name on disk, and exactly one `is_latest=1` row per
  `(namespace, type, modelId, name)` in the catalog. Every mutating path
  restores both before returning: `save`, `append`, `rename`, `delete`,
  `collectGarbage` and deferred advance. The `is_latest` row is also
  `is_step_latest`.
- Only the owner (same `ownerType` and `ownerRef`) may add a version to an
  existing name (`Data.isOwnedBy`, enforced in `save` and `allocateVersion`).
- `tags.type` is always present: writers set `resource` or `file`, and callers
  cannot omit it (`DataMetadataSchema`).
- A name's live versions share one kind: `save`, `saveDeferred` and
  `allocateVersion` refuse a version whose kind differs from the latest, with
  `DataKindConflictError` (`data_kind.ts` `assertKindContinues`). The kind is
  the reserved `_swamp.kind` tag, else `tags.type` when it names a kind; a
  delete or rename marker starts a new history. The composite repository also
  checks the other store, so a lifetime change cannot switch a name's kind
  between the ephemeral and persistent stores. `swamp doctor datastores`
  reports names already holding both kinds (`mixed_kind_names`).
- A name's live versions may carry several specs. `save`, `saveDeferred` and
  `allocateVersion` report a version whose spec differs from the latest's as
  `replacedSpec` (`data_kind.ts` `specChangeOf`), from the read the kind check
  makes. The writers raise it as `data_spec_change_warning` once such a write
  is finalized (a deferred one before its step promotes it), and serve returns
  it to a remote worker on the response that commits the version. The
  composite repository compares against the latest a read by name sees, the
  ephemeral store's when it holds the name. Two concurrent writes can read the
  same latest, so the warning is best-effort. Within one method execution a
  second spec for a name is still refused (`ExecutionOutputNames`).
- Names never contain path separators, `..` or NUL, and `latest` is reserved.
  The repository also asserts that every computed path stays under its base
  directory (`assertSafePath`, `assertPathContained`).
- Sensitive values are replaced by vault references before bytes are written.
  A spec with sensitive fields and no configured vault cannot be saved.
- Catalog rows are derived state. Deleting `_catalog.db` loses no local data;
  the next query rebuilds it from `metadata.yaml`. It does drop foreign rows
  fetched by `swamp datastore catalog pull` (`catalog_store.ts`
  `bulkUpsertForeign`); pull again to restore them.
- Every public mutation that starts from a clean state (`save`, `append`,
  `delete`, `rename`, `allocateVersion`, `finalizeVersion`,
  `removeLatestMarker`) calls `markDirty` before touching disk.
  `collectGarbage` and `pruneExcessVersions` notify per removed path in their
  loops. The deferred `advanceLatestMarkers` / `rollbackVersions` do not
  notify; they rely on the earlier `saveDeferred` / `finalizeVersionDeferred`
  signal (`unified_data_repository.ts`).

## Known limits

- The kind check reads the latest version, then allocates: two parallel steps
  of one model writing one name with different kinds at the same moment can
  both commit, as the ownership check shares the window. A version written
  before `_swamp.kind` whose spec overrode `tags.type` has no known kind, so
  the next write to that name is not checked and doctor cannot see it.

- Write-time GC inside `save` enforces only integer version caps
  (`unified_data_repository.ts` `pruneExcessVersions`). Duration-based
  `garbageCollection` waits for the post-run `autoGc` pass or `swamp data gc`.
- Workflow steps get the write-time cap — `WorkflowExecutionService` passes
  the repo's `autoGc` to the data repositories it builds — but not the post-run
  pass, so duration-based caps and lifetime expiry for data written by a
  workflow wait for `swamp data gc`.
- `job` and `workflow` lifetimes have no dependency tracking of their own; they
  expire when the run record is gone. Such data with no `workflowRunId` never
  expires
  (`data_lifecycle_service.ts` `isExpired`).
- Deleting a name does not update the `ModelOutput` records that reference it.
- Ephemeral data does not survive workflow suspension; a resume starts a new
  in-memory store
  ([data-query.md](../enablers/data-query.md#lifecycle-scoping)).
- Cross-namespace reads (`ns:model`) need the catalog. Without it, the
  filesystem fallback logs a warning and reads the caller's own namespace
  (`data_access_service.ts`).
- `swamp data delete` and `swamp data gc` cannot reach data whose definition is
  gone. Only `swamp data prune` can, and it infers orphans: a definition missing
  during a branch switch looks orphaned. It refuses while a definition file that
  is there cannot be read, or an extension's workflow file is missing
  ([datastores.md](../enablers/datastores.md#orphaned-data-reclamation-swamp-data-prune)).
- The data plane's `Content-Length` check measures the body a worker sends,
  which carries sensitive values in full, while the writer measures the stored
  form with vault references in their place. A resource with large sensitive
  fields can be refused over serve that a local run would store.
- On serve each worker write builds its own writer, so the size warning repeats
  on every write of an oversized item rather than once per run. A running
  `swamp serve` reads `resourceSize` once per repository and does not see an
  edit to it until it restarts.
- The load guard counts uncollected garbage as heap in use, so an item over
  64 MiB near the limit can be refused that V8 would have fit after a
  collection. CEL `model.<name>.resource` still loads every latest resource of
  the behavior on first access, not just the one referenced.
- Only the `--select content` projection counts what a query already holds. A
  query without `--select`, or one whose select reads attributes, hydrates each
  match, local or from another namespace, against the floor on its own size, so
  a page of many matches each under 64 MiB is not refused before the heap runs
  out.
- The repository constructor still defaults its namespace to solo. The in-code
  note on `FileSystemUnifiedDataRepository` says every direct construction site
  must pass the configured namespace via `namespaceFromResolver`, or it will
  stamp solo rows against namespaced paths.
