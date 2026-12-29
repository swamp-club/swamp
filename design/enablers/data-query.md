---
audience: maintainer, operator
enables: [data]
last-verified: 2026-08-28 @ 3d5955a9
---

# Data Query

Data query is the general way to find data artifacts across behaviors with CEL
predicates. Queries filter on artifact metadata (behavior name, spec name, tags,
version, etc.) and optionally on JSON content.

It is available in three places, all with the same predicate syntax and
fields:

- **CLI**: `swamp data query '<predicate>'`
- **CEL expressions**: `data.query('<predicate>')` in definitions and workflows
- **Extension methods**: `context.queryData('<predicate>')` in method
  implementations

## Query is the primitive; helpers are shortcuts

Every `swamp data` read subcommand and every `data.*` CEL helper answers a
question a `data query` predicate could, over the same `DataRecord` fields. Not
all of them read the catalog. On the CLI, only `data search` and `data query`
read `_catalog.db` (`src/cli/commands/data_search.ts`,
`src/infrastructure/persistence/catalog_search_adapter.ts`). `get`, `list` and
`versions` use the filesystem repository
(`src/libswamp/data/{get,list,versions}.ts`).

The shortcuts read more clearly, so **prefer the shortcut when it fits**. Use
`data query` / `data.query()` directly for a multi-field predicate, a
projection, tag filters beyond a single key, or history beyond a single
version.

`swamp data get` is deprecated: `data query` is the CLI read path for a single
item. `data get` still returns the item, but every read carries a deprecation
warning and a `replacementQuery` naming the equivalent `data query` command
(`src/domain/data/data_query_command.ts`). Its `--workflow` form returns the
highest-versioned match (the first step on a tie) when several steps in a
run wrote the same data name
(swamp-club#2948), so it warns with the other matches; a query that names
`workflowRunId`, `jobName` and `stepName` selects one item.
The printed `replacementQuery` names a behavior's data by `modelType` and
`modelId`, which survive a rename, and report output (which records no run) the
same way. A read whose content may not be UTF-8 text (a non-text content type,
or text that came back base64-encoded) is replaced by a query that selects
`{"content": content, "contentEncoding": contentEncoding}` instead of
`content` alone, with `--json`, since base64 is read from the JSON result.
The CLI appends its own `--server` / `--repo-dir` to every
printed query.

`data get`, `data versions` and `data list` resolve a behavior's definition
first. When no definition matches, they read the owner the catalog records for
that name or id in the repository's own namespace (`recordedOwners`), so data
outlives a deleted or per-run definition as it does for `data query`. A name
recorded under several owner ids is refused with those ids, and passing an id
reads that owner. A name with no definition and no recorded data is still
`Behavior not found`.

A workflow-scoped `data get` or `data list` names an item whose definition is
gone by the item's own `modelName` tag, as `data query` names its row, and by
the owner id only when the item has no such tag
(`WorkflowDataService`). Serve authorizes that read on the same name. A
behavior-scoped read of a gone definition is authorized on every name the
owner's data was written under, because it can reach any version; a
workflow-scoped read reaches only the version its run recorded, so that
version's name is the whole identity.

### CLI shortcuts

Deprecated `data get` forms map to these queries:

| Deprecated command                             | Query                                                                                                                                   |
| ---------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `swamp data get <m> <n>`                       | `swamp data query 'model("<m>") && name == "<n>"' --select content`                                                                     |
| `swamp data get <m> <n> --version 2`           | `swamp data query 'model("<m>") && name == "<n>" && version == 2' --select content`                                                     |
| `swamp data get --workflow <w> --run <id> <n>` | `swamp data query 'workflowRunId == "<id>" && jobName == "<j>" && stepName == "<s>" && name == "<n>" && version >= 0' --select content` |
| `swamp data get --workflow <w> <n>`            | `swamp data query 'workflowRunId == latestRun("<w>") && jobName == "<j>" && stepName == "<s>" && name == "<n>" && version >= 0' --select content` |

Add `--single` to any of these to get one bare object under `--json`, as
`data get --json` printed (see [Single result](#single-result---single)).

`model("<m>")` resolves `<m>` as `data get` does and matches rows by the
resolved definition's `modelType` and `modelId` (see [Owning behavior of a data
item](#owning-behavior-of-a-data-item)). `modelName` is the name stamped on the
data when it was written, so `modelName == "<m>"` differs from `data get` after
a behavior rename, for data with no `modelName` tag, and after a behavior is
deleted and recreated under the same name. A `--version` read of a data name
that was since renamed has no query equivalent: the rename drops the old name's
catalog rows (see [Rename Forwards](#rename-forwards)).

A query matches the instance `name` exactly, where `data get` fell back to the
spec name; match a spec with `specName == "<s>"`. For a binary item, select
`{"content": content, "contentEncoding": contentEncoding}` so a base64 body can
be told from text (see [Binary content](#binary-content)). When a query with a top-level
`name == "<n>"` matches nothing, swamp builds its spec-name counterpart
(`buildSpecNameFallback` in `query_predicate.ts`): `name` becomes `specName`,
the other top-level string and `version` equalities and any `model("<m>")`
call are kept, and anything else is dropped. If something was dropped, it first runs the kept equalities with
`name` (limit 1): a match there means a dropped condition excluded the data,
not the name, so there is no hint. Otherwise it runs the spec-name predicate
(limit 1) and on a match returns `specNameHint` with `suggestedPredicate` and
`otherFiltersDropped` (log mode prints the command, and notes the dropped
conditions). Both probes use the caller's `include` filter, so the hint never
reveals data the caller may not read; a failed probe only omits it, and the
interactive TUI does not probe. With `--single`, where no match is an error,
the hint is appended to the `QUERY_NO_MATCH` message. `latestRun("<w>")` follows
a workflow's latest run, as `data get --workflow` does without `--run` (see
[Latest run of a workflow](#latest-run-of-a-workflow)). A workflow read without
`--run` also names this latest-run query, in its deprecation warning and as
`latestRunQuery` in `--json` output.

The opposite case, a query by name that matches records of more than one spec,
warns (`predicateConstrainsName` in `query_predicate.ts`, `findSpecCollisions`
in `spec_collision.ts`). The predicate must have a top-level `name == "<n>"` or
`name in [...]`, no `specName` or `tags.specName` reference, and no `version`
or `isLatest` reference, since a history read legitimately returns one item's
versions of different specs. `DataQueryService.queryPage` checks the records
`include` accepted before projecting, so a `select` query warns too and no
unreadable record is named, and returns the collisions as `specCollisions`.
libswamp turns them into one `warnings` entry, which `swamp data query` logs to
stderr and puts in `--json` output, and serve's `data.query` carries in its
reply. An extension's `context.queryData` logs it on the method's logger; a
worker checks its whole data-plane result itself, since serve refuses a
worker's `select`. During a workflow run with an ephemeral store,
`CompositeDataQueryService` checks the merged records; a `select` there keeps
each store's own collisions, since projections cannot be merged. A sorted or
cursor-paged query is checked one page at a time, and the CEL `data.*`
functions and the interactive TUI do not check.

The remaining read subcommands are shortcuts:

| Shortcut                              | Underlying query                                                                            |
| ------------------------------------- | ------------------------------------------------------------------------------------------- |
| `swamp data list <m>`                 | `swamp data query 'modelName == "<m>"'`                                                     |
| `swamp data list <m> --type resource` | `swamp data query 'modelName == "<m>" && dataType == "resource"'`                           |
| `swamp data list --workflow <w>`      | `swamp data query 'workflowRunId == latestRun("<w>") && version >= 0'`                      |
| `swamp data list --workflow <w> --run <id>` | `swamp data query 'workflowRunId == "<id>" && version >= 0'`                                |
| `swamp data versions <m> <n>`         | `swamp data query 'modelName == "<m>" && name == "<n>" && version >= 0' --select 'version'` |
| `swamp data search --tag env=prod`    | `swamp data query 'tags.env == "prod"'`                                                     |

`data list --workflow` also lists the run's report output, which records no
run id on the data, so the query leaves it out. `workflowName == "<w>"` is not
the same read: it returns the latest version of each item the workflow wrote,
which can come from different runs.

`integration/data_query_get_parity_test.ts` holds the first two deprecated
`data get` rows and the `data versions` row to their queries on the filesystem
datastore, a full-hydration custom datastore and a hand-wired lazy-hydration
setup, after a pull, an invalidate and a catalog rebuild. On a lazy datastore
`data query` downloads a body it needs and does not yet have, as `data get`
does (see [datastores.md](./datastores.md#getcontentsync-limitation)), so a
broad attribute predicate downloads the body of every row that passes its
metadata terms, and a query with no `select` downloads the body of every JSON
row it returns, because results carry `attributes`. A `select` that reads
`content` downloads the body of each item it returns, after `include` has run,
whatever its content type (see [Binary content](#binary-content)). A `select`
over metadata fields only downloads nothing. A failed download fails the query,
as it fails `data get`. One difference remains: `data get` follows a renamed
item's forward reference while a query by the old name matches nothing
(swamp-club#2972).

### CEL shortcuts

| Shortcut                      | Underlying query                                                           |
| ----------------------------- | -------------------------------------------------------------------------- |
| `data.latest("m", "n")`       | `data.query('modelName == "m" && name == "n"')[0]`                         |
| `data.version("m", "n", 2)`   | `data.query('modelName == "m" && name == "n" && version == 2')[0]`         |
| `data.listVersions("m", "n")` | `data.query('modelName == "m" && name == "n" && version >= 0', 'version')` |
| `data.findByTag("k", "v")`    | `data.query('tags.k == "v"')`, latest per step                             |
| `data.findBySpec("m", "s")`   | `data.query('modelName == "m" && specName == "s"')`, latest per step       |

A shortcut returns the same `DataRecord[]` type and fields as the equivalent
`data.query()` call. Execution differs in four ways
(`src/domain/expressions/model_resolver.ts`):

- `data.latest()` with no namespace prefix looks on the filesystem first
  (`dataRepo.findByName` on the behavior's coordinates) and falls back to the
  catalog only on a miss. With an `ns:` prefix it reads the catalog with the
  namespace clause and never the caller's own behavior of that name.
  `data.version()` always queries the catalog.
- Every helper except `data.query()` adds `&& ns == "<own namespace>"` unless
  the behavior name has a namespace prefix (`routeNamespace`).
- `data.findBySpec()` and `data.findByTag()` keep only the newest record per
  `(modelName, name, stepName)` (`deduplicateByName`).
- `data.findBySpec()` and `data.findByTag()` query with `latestPerStep`, so
  they match each workflow step's latest version (`is_step_latest`) rather
  than the single latest (`is_latest`). When several steps wrote one data
  name, they return a record per step where `data.query()` returns one.

**specName ambiguity detection:** `data.latest()` throws a `UserError` when its
lookup argument equals a `specName` tag shared by several data items under the
same behavior. An exact data name that differs from the specName is unaffected,
even if sibling items share the spec. Use `data.findBySpec()` to query by
specName. The raw `data.query()` equivalent skips this check, and the error
leads with it; renaming the data item lasts only while nothing writes the old
name again. A method run whose new data name creates the clash
(`DataQueryService.specNameClash`, the same rule) warns on the
`swamp.data.spec-name-clash` category, not the run's own logger, so it shows
without `--log`, even when the run then fails. It never fails the run and checks
only version 1. It never backfills: an unpopulated catalog is read as it stands,
since write-through keeps new rows current, with each candidate row confirmed on
disk. JSON output does not carry it. When the lookup found the record through the behavior's definition, rows a retyped behavior left
under its old type (same id, another type — what `data prune` reclaims as
orphaned) are not counted as peers.

**Spec name passed as a data name:** `data.latest()` and `data.version()` match
the data (instance) name, which a behavior may write under a different name than
its spec (e.g. spec `syncRunSummary` as `sync-<timestamp>`). When a
non-optional select fails on such a miss, the evaluator
(`CelEvaluator.explainMissedLookups`) asks
`DataNamespace.specInstanceNames()` for the data names written under that spec
— same namespace scoping as `data.latest()` — and appends them to the error,
newest first, with a pointer to `data.findBySpec()`. The lookup runs only on
the error path.

### Null-safe access (.?)

`data.latest()` and `data.version()` return `null` when the named instance
doesn't exist. Use `.?` (optional select) to chain through a possibly-null
result without throwing:

```cel
data.latest("m", "n").?attributes.?payload.?findings           // null if missing
data.latest("m", "n").?attributes.?findings.orValue([])        // [] if missing
data.latest("m", "n").attributes.findings                      // throws if missing
```

Details: [expressions.md](./expressions.md#null-safe-optional-access-).

### Cross-namespace queries (giga-swamp Phase 4)

Behavior-name helpers (`data.latest`, `data.version`, `data.findBySpec`,
`data.listVersions`) accept namespace-prefixed behavior names. `data.findByTag`
takes no behavior name and always searches the caller's own namespace
(`model_resolver.ts` `findByTag`):

| Syntax | Scope |
| --- | --- |
| `data.latest("model", "name")` | Own namespace only (default) |
| `data.latest("infra:model", "name")` | Target namespace `infra` |
| `data.latest("*:model", "name")` | All namespaces (errors if ambiguous) |

`data.query()` spans all namespaces by default, with no implicit namespace
filter. Filter with the `ns` field:

| Query | Scope |
| --- | --- |
| `data.query('modelType == "aws/ec2/vpc"')` | All namespaces |
| `data.query('ns == "security"')` | Security namespace only |
| `data.query('ns == ""')` | Solo-mode data only |

The field is `ns`, not `namespace`, because `namespace` is a reserved
identifier in CEL.

## DataRecord

`data.query()` returns `DataRecord[]`, the same type as `data.latest()`,
`data.version()`, `data.findByTag()`, `data.findBySpec()`, and
`context.readModelData()`. As part of this work, `DataRecord` gains metadata
fields:

```typescript
interface DataRecord {
  id: string;
  name: string;
  version: number;
  isLatest: boolean;
  createdAt: string;
  // Provenance namespace (giga-swamp Phase 2). Identifies which repo produced
  // this data within a shared datastore. Empty string ('') in solo mode.
  namespace: string;
  attributes: Record<string, unknown>;
  tags: Record<string, string>;
  modelName: string;
  modelId: string;
  modelType: string;
  specName: string;
  dataType: string;
  contentType: string;
  lifetime: string;
  // Version retention: a count, or a duration such as "30d"; "" when unknown
  garbageCollection: number | string;
  // "deleted" for a deletion marker, "active" otherwise; "" when unknown
  lifecycle: "active" | "deleted" | "";
  ownerType: string;
  streaming: boolean;
  size: number;
  content: unknown; // parsed object for JSON, text for other text types
  // Local path of the stored content file; "" unless requested (see below)
  path: string;

  // Provenance fields — promoted from tags/ownerDefinition to first-class.
  // Empty string when the data was not produced inside a workflow.
  ownerRef: string;
  workflowRunId: string;
  workflowName: string;
  jobName: string;
  stepName: string;
  source: string;
}
```

Standalone exported mapper functions in `data_record_mapper.ts` fill every
`DataRecord` field: `fromRow()` for catalog-backed queries, `fromData()` for
version lookups, `fromResourceHandle()` for workflow step resource outputs, and
`fromFileHandle()` for file-kind outputs. The provenance fields are additive,
so code reading `record.name` or `record.attributes` still works.

`path` is the local filesystem path of the version's stored content (its `raw`
file). It is filled only when the caller opts in with
`DataQueryOptions.includeContentPath`. The only caller that does is the CEL
`data.*` namespace (`ModelResolver.buildDataNamespace`), so that
`data.latest(...).path` can replace the deprecated
`model.<name>.file.<spec>.<instance>.path`. Everywhere else `path` is `""`:
`swamp data query`, the serve `data.query` handler, remote-worker `queryData`,
and extension `readModelData`/`queryData`. Host filesystem paths therefore
never cross the serve boundary, including through a `select` projection.

Even when requested, `path` is `""` for a record from another namespace in a
shared datastore, for ephemeral data (held in memory), and when the file is not
on local disk (see [datastores.md](./datastores.md), lazy hydration).
`localContentPath()` in `data_record_mapper.ts` holds that rule. `path` is not
a predicate field, because filtering on a host path is not a catalog query.

For JSON resources (`contentType == "application/json"`), `attributes` holds
the parsed content, as `data.latest()` and other accessors already do. For
non-JSON data, `attributes` is `{}`.

`data.query()` results are interchangeable with those of any other data
accessor, in both directions.

## Filter Context

The predicate is evaluated against each `DataRecord`. Filterable fields:

| Field | Type | Description |
| --- | --- | --- |
| `id` | string | Data artifact UUID |
| `name` | string | Data artifact name |
| `version` | int | Version number |
| `isLatest` | bool | Whether this is the artifact's latest version |
| `createdAt` | string | ISO-8601 timestamp |
| `attributes` | map | Parsed JSON content (lazy-loaded; `{}` unless `contentType` is `application/json`) |
| `tags` | map | All tags as key-value pairs |
| `modelName` | string | Owning behavior name as of the write (from the `modelName` tag; a behavior rename does not update it) |
| `behaviorName` | string | The behavior spelling of `modelName`: the same value (swamp-club#3410). Records and JSON output carry only `modelName` |
| `modelId` | string | Owning behavior id (stable across renames) |
| `modelType` | string | Owning behavior type |
| `specName` | string | Output spec name |
| `dataType` | string | `"resource"` or `"file"` |
| `contentType` | string | MIME type |
| `lifetime` | string | Lifetime policy |
| `garbageCollection` | int or string | Retention policy: a version count, or a duration such as `"30d"`; `""` when unknown (a foreign row from an export older than the field) |
| `lifecycle` | string | `"deleted"` for a deletion marker (the version a `kind: delete` method writes), `"active"` otherwise; `""` when unknown (a foreign row from an export older than the field). Per version: under the default latest-only scope, `lifecycle == "active"` keeps only resources that still exist; `lifecycle != "deleted"` also keeps unknown rows |
| `ownerType` | string | `"model-method"`, `"workflow-step"`, or `"manual"` |
| `streaming` | bool | Whether data is append-only |
| `size` | int | Content size in bytes |
| `content` | dyn | Parsed object for JSON, raw text for other text types (lazy-loaded); reading it on a non-text item is an error — see [Binary content](#binary-content) |
| `ownerRef` | string | Behavior definition ID that owns this data |
| `workflowRunId` | string | Workflow run ID (`""` outside workflows) |
| `workflowName` | string | Workflow name (`""` outside workflows) |
| `jobName` | string | Job name (`""` outside workflows) |
| `stepName` | string | Step name (`""` outside workflows) |
| `source` | string | Provenance source (e.g. `"step-output"`, `""`) |
| `ns` | string | Namespace slug (`""` in solo mode); alias for `DataRecord.namespace` |

All fields except `attributes` and `content` are metadata stored in the catalog.
Those two load from disk per row, on demand. They load only when the predicate
touches them (a metadata term earlier in `&&` skips the read), or when a
matching row's result or `select` projection needs them. If a body read fails
for a matching row, the query fails instead of silently skipping the row.

`attributes` holds parsed JSON (for `application/json` only). In a predicate,
`content` is the raw text string for a text content type, decoded leniently.
The text types (`src/domain/data/content_type.ts` `isTextContentType`) are
`text/*`; the text-based `application/*` types JSON, NDJSON, YAML
(`application/yaml`, `application/x-yaml`), XML, TOML, JavaScript,
ECMAScript, shell, SQL and GraphQL; and any type with a `+json`, `+xml` or
`+yaml` structured-syntax suffix. Parameters (`; charset=utf-8`) and case are
ignored. For `application/json` it is the same parsed object as
`attributes` (`src/domain/data/data_record_mapper.ts` `parseContent`). A
`select` projection reads `content` for every content type without losing a
byte (a leading UTF-8 byte-order mark is dropped, as `data get` drops it); see
[Binary content](#binary-content).

### Binary content

`content` is a text concept in a predicate: binary bytes have no text to match
against. A predicate that reads `content` on an item whose content type is not
text fails the query with `BinaryContentPredicateError`
(`src/domain/data/binary_content_predicate_error.ts`), naming the item, rather
than silently skipping it (swamp-club#2959). The check uses the catalog's
`contentType`, so no bytes are read to make it, and it applies even when CEL
would absorb the error (`content == "x" || true`). Guard the content condition
with the type, which `&&` short-circuits. This guard covers `text/*`; add the
other text types when they should match too:

```cel
contentType.startsWith("text/") && content.contains("error")
```

With an `include` callback (`swamp serve`), a violating item goes through
`include` like any match, and only one the caller may read raises the error;
others are dropped as non-matches, so neither the error nor its absence
reveals an unreadable item. Either way, only a violation evaluated before the
query's limit was reached counts: with `include`, matching runs ahead in
batches, so violations are walked in evaluation order with the matches and
ignored once the accepted page is full. A query that stops at its limit first
does not fail, with or without `include`.

A `select` that references `content` or `contentEncoding` reads each item's
bytes in the projection step, after `include` has run
(`DataQueryService.projectedContents`). The async `query()` reads them with
`getContent`, so a lazily-synced body is downloaded as `data get` downloads it;
`querySync` (CEL `data.listVersions()`) reads local disk only; CEL
`data.query()` uses the async `query()`. Bytes are represented as `data get`
represents them (`src/domain/data/content_encoding.ts` `encodeContent`): UTF-8
text when the bytes are valid UTF-8, otherwise base64. `contentEncoding`
(`utf-8` or `base64`) says which, and exists only in a projection — naming it
in a predicate is an unknown-field error, since answering it would read every
candidate's bytes. JSON items keep `content` as the parsed attributes, with
`contentEncoding` `utf-8`; the projection's result is coerced with
`coerceBigIntsShared`, which hands back a plain object or array untouched when
nothing in it needs converting, so a large `--select content` holds the parsed
content once rather than beside a rebuilt copy. An item whose bytes are not on
this host (any item from another namespace in a shared datastore, or a non-JSON
item whose file is missing) projects `content` and `contentEncoding` as `null`,
never as empty content. A leading UTF-8 byte-order mark is dropped from `utf-8`
content, as `data get` drops it. The same rules apply to `data.query()` in CEL
expressions.

```bash
# Download a binary item
swamp data query 'modelName == "site" && name == "logo"' \
  --select '{"content": content, "contentEncoding": contentEncoding}' --json \
  | jq -r '.results[0].content' | base64 -d > logo.png
```

## Provenance-Based Filtering

Data produced inside a workflow carries provenance fields directly on the record
(`workflowRunId`, `workflowName`, `stepName`, etc.). They are queryable like any
other `DataRecord` field; the framework applies no hidden scoping.

To scope results to one workflow run, write the predicate yourself:

```cel
modelName == "dedup" && specName == "episode" && workflowRunId == "run-uuid"
```

No data access function scopes by workflow run. Only `data.query()`,
`context.queryData()` and `context.findResource()` are fully unscoped. The
behavior-name helpers and `context.readModelData()` add an own-namespace filter
(see above) and nothing else. Any other scoping must be written into the
predicate.

**Step-aware versioning:** the catalog keeps two latest flags per row
(`CatalogStore.upsertNewVersion`, `computeLatestFlags`):

- **`is_latest`** marks exactly one row per `(namespace, type, model, data)`:
  the highest promoted version, whatever its `step_name`. It backs `isLatest`
  and the implicit latest-only filter, so `data.query()`, `swamp data query`,
  `swamp data search`, `context.readModelData()` and `context.queryData()`
  return one version per data name even when several workflow steps wrote it
  (swamp-club#2520).
- **`is_step_latest`** marks each workflow step's latest version, with
  asymmetric demotion rules based on `step_name`. A method-run write
  (`step_name = ""`) demotes every lower row. A workflow-step write demotes
  lower rows with the same `step_name` and lower method-run rows. Other
  steps' rows are untouched, so different workflow steps writing the same data
  name keep independent version chains (swamp-club#1761, swamp-club#1802). The
  `is_latest` row is always also `is_step_latest`.

Version order, not arrival order, decides both flags, so parallel steps that
promote out of order converge on the same flags a rebuild derives. Only the
collection helpers (`findBySpec`, `findByTag`) read `is_step_latest`, so they
may return several records for one data name written by different workflow
steps; an older step's record reports `isLatest: false`. `data.latest()`
returns the single latest record regardless of step.

Removing versions (`swamp data delete --version`, GC, the version cap, rolling
back a deferred write, or dropping a row whose version another repository
deleted) recomputes both flags with `computeLatestFlags` over the group's
remaining promoted rows, in the same transaction as the removal
(`CatalogStore.removeVersion`, `bulkRemoveVersions`). A step whose latest was
removed falls back to its previous version (swamp-club#2975). A deferred write
is registered as pending (`is_pending = 1`, neither flag) as soon as its
version is allocated, before any of its files reach disk, and stays pending
until it is promoted or rolled back; the recompute skips it. Delete and GC
choose the new latest from promoted versions only, and GC and the write-time
version cap never count, keep or prune a pending version, so an in-flight
deferred write is never promoted early. When only pending versions are left,
the latest marker keeps naming the deleted version, so reads find nothing until
the write is promoted; if the write is rolled back instead, the emptied name is
removed. A backfill never overwrites a pending row and derives the other rows'
flags without it, inside one transaction; only a catalog rebuilt from an empty
table (a schema change) treats an in-flight write as promoted, and rolling it
back afterwards still recomputes the flags. A pending row records the pid and
host identity (hostname, plus pid namespace on Linux) of the process that wrote
it. GC (not a dry run) first rolls back each pending write of the behavior whose
writer had this process's host identity and is no longer alive, since nothing
else will promote or roll it back, and removes a data name that leaves with no
versions. A row from another host or container, the current process or a live
pid stays in flight. Promotion clears a row's pending mark before it moves the
latest marker, and reclaim skips a version the marker names, so a promotion
that stopped halfway is never reclaimed. If writing a deferred version fails,
the write removes its own version and pending row.

**Vault resolution:** the query service never resolves vault references.
`data.query()`, `data.version()`, `data.findBySpec()` and `data.findByTag()` in
CEL, `context.queryData()` in extension methods, and `swamp data query` return
schema-marked sensitive fields as the stored `vault.get(...)` reference. On the
typed path (typed-secrets Section 6.2, behind the internal option) the
expression-facing `data.query()` reads them as `Secret` values instead, while
the command and `context.queryData()` keep the stored reference. The
reads that resolve those fields are `data.latest()` with an exact behavior name,
`steps.<name>.outputs` and `model.<name>.resource` in CEL, which record each
value in the run's `RunSensitiveValues`, and `readResource()` and
`readModelData()` in extension methods. `data.latest()` with a wildcard behavior
name goes through the query service and returns the stored reference. See
"Read-Side Resolution" in `design/primitives/vaults.md`.

### Latest run of a workflow

`latestRun("<workflow>")` returns the id of a workflow's most recent run, so
`workflowRunId == latestRun("deploy")` selects the data that run wrote
(swamp-club#2957). Latest is the run with the most recent `startedAt`, whatever
its status, the same run `data get --workflow` and `data list --workflow` read
without `--run` (`WorkflowRunRepository.findLatestByWorkflowId`).

- The argument is a workflow name or id, as a string literal. Each workflow is
  resolved once per query, before any row is read
  (`src/domain/data/query_predicate.ts` `collectLatestRunWorkflows`); a
  per-row argument such as `latestRun(workflowName)` is an error.
- An unknown workflow is an error. A workflow with no runs resolves to `null`,
  so `workflowRunId == latestRun("<w>")` matches nothing and
  `workflowRunId != latestRun("<w>")` matches every latest row (every version,
  with `version >= 0`).
- Add `version >= 0`, as for any read by `workflowRunId`: a later write
  elsewhere can demote the run's item from latest, and the run still holds it.
  A step that wrote the same name twice in one run then returns both versions.
  When a latest-only query referencing `workflowRunId` returns no matches,
  the CLI suggests `&& version >= 0` on stderr, including with `--json`.
  The hint makes no extra query and does not imply that older versions exist.
  It skips `--limit 0`, cursor pages and `--single` errors.
- It is available in `swamp data query` only. The caller passes the resolver
  per query (`DataQueryOptions.latestRunResolver`); `data.query()` in CEL and
  `context.queryData()` pass none, and a query there that calls `latestRun`
  fails.
- Over `swamp serve`, `latestRun` needs `read` on the workflow and on every
  workflow its latest run is recorded under, as a history read of that run
  does. A refusal is audited and fails exactly as an unknown workflow does,
  naming only the argument.

### Owning behavior of a data item

`model("<model>")` is true for the rows stored under a behavior's current
definition, so `model("scanner") && name == "result"` reads what `data get
scanner result` reads (swamp-club#2960). The argument resolves as `data get`'s
behavior argument does: definition name first, then exact definition id
(`findDefinitionByIdOrName`), and rows match on the resolved definition's
`modelType` and `modelId`, not on the `modelName` tag.

- The argument is a behavior name or definition id, as a non-empty string
  literal. Each behavior is resolved once per query, before any row is read
  (`src/domain/data/query_predicate.ts` `collectModelReferences`), and a
  predicate may name at most 32 distinct behaviors (`MAX_MODEL_REFERENCES`); a
  per-row argument such as `model(modelName)` is an error.
- An unknown behavior is an error (`Behavior not found`), as in `data get`.
- The caller passes the resolver per query (`DataQueryOptions.modelResolver`).
  The CLI and TUI pass `createModelReferenceResolver`
  (`src/domain/models/model_lookup.ts`); `data.query()` in CEL and
  `context.queryData()` pass none, and a query there that calls `model`
  fails. It is rejected in `--select`.
- Matching evaluates in a cloned environment whose `model()` reads the row
  being evaluated from a variable local to the match, so concurrent queries
  never see each other's resolutions.
- Over `swamp serve`, `model` needs `read` on the data of the behavior it
  resolves to, as a behavior-scoped `data.get` does. A refusal is audited and
  fails exactly as an unknown behavior does, naming only the argument.
- `behavior("<behavior>")` is the behavior spelling of `model("<model>")`
  (swamp-club#3410). It is collected by the same `collectModelReferences`,
  resolved by the same resolver (so serve authorizes it identically),
  registered as the same function under its own name, pushed down the same
  way and refused in `--select` the same way. Errors name the function as it
  was typed. `behaviour()` is not a synonym. The equivalent query `data get`
  prints keeps the `model(...)` form. A server older than swamp-club#3410
  refuses a predicate using `behavior()` or `behaviorName` as an unknown
  field.

## Predicate Syntax

Predicates are standard CEL expressions that return a boolean. Any CEL
operator or built-in function works.

```cel
modelName == "ingest-pipeline" && specName == "result"

tags.env == "prod" && tags.team == "platform"

specName == "result" || specName == "summary"

name.contains("episode") && version > 3

streaming && ownerType == "workflow-step"

modelName == "scanner" && attributes.status == "failed"
```

### Field Validation

Before evaluation, swamp walks the predicate AST to check that every identifier
is a known query record field. Unknown fields produce an error
(`src/domain/data/query_predicate.ts` `validateFieldReferences`). The message
pluralises to `Unknown fields` and lists the available names alphabetically:

```
Error: Unknown field "model" in query predicate.
Available: attributes, behaviorName, content, contentType, createdAt,
  dataType, garbageCollection, id, isLatest, jobName, lifecycle, lifetime,
  modelId, modelName, modelType, name, ns, ownerRef, ownerType, size, source,
  specName, stepName, streaming, tags, version, workflowName, workflowRunId
Functions: latestRun("<workflow>"), model("<model name or definition id>"),
  behavior("<behavior name or definition id>")
```

The predicate and `--select` are then type-checked against the environment the
query evaluates in: the view's, with `latestRun()`, `model()` and `behavior()`
registered (`assertTypeChecks`). A call that environment does not define, such
as a typo or `now()`, which the query environment leaves out, fails the query
with cel-js's reason rather than failing on every row and matching nothing:

```
Error: Invalid query predicate: found no matching overload for 'nosuchfn()'
Functions: latestRun("<workflow>"), model("<model name or definition id>"),
  behavior("<behavior name or definition id>")
```

A `now()` call adds that a query cannot read the clock and should compare
`timestamp(createdAt)` against a `timestamp("...")` literal.

The same step checks both expressions against the type of each field
(`src/domain/data/query_field_types.ts`), so a comparison across types fails
the query even where it would evaluate to `false` or sit behind a
short-circuit:

```
Error: Invalid query predicate: no such overload: string == int
```

- The types are declared in a copy of the environment used only to check;
  evaluation still sees every field as `dyn`.
- `size` and `version` are numbers on a record, which CEL reads as `double`.
  Comparing them with an int literal works, also inside a list or map
  (`2 in [version]`, `{"s": size} == {"s": 100}`); integer arithmetic needs
  `int(size) % 2 == 0`.
- cel-js refuses some of those forms between declared types although they
  evaluate. `checkFieldTypes` looks at the node it refused: where the operand
  types can be equal, or the node joins two lists or indexes one by a `double`,
  it gives the node its result type and checks on. A form no record can match,
  such as `size in [5u]`, stays refused.
- Comparing any field with `null` passes, and `dyn(name) != 5` opts a
  comparison out of the check, which the error says. `dyn()` does not help
  arithmetic or ordering, which fail on the values too.
- `swamp workflow validate` and `swamp behavior validate` run the same checks on
  a `data.query()` whose predicate or select is a string literal
  (`checkDataQueries`), so a stored query that would fail is reported before a
  run. An argument built at run time is not known then and is not reported.
- `attributes`, `content` and `garbageCollection` have no fixed type, so a
  mismatch on them is still found per row, and that row is skipped.
- An integer division or modulo by a literal zero fails the query, as does a
  predicate whose type is neither `bool` nor `dyn`. `--select` may have any
  type.

The list macros `all`, `exists`, `exists_one`, `filter` and `map` bind a name
that is in scope only inside the macro body, so it is not checked as a field
there. The macro's receiver and every other identifier in the body are still
checked, and the bound name used outside its macro is an unknown field. A bound
name that matches a field shadows that field inside the body, as cel-js
evaluates it. This lets a predicate search a list stored in a record's
attributes, such as the components of a CycloneDX SBOM:

```
swamp data query 'modelName == "golden-gce" &&
  attributes.components.exists(c, c.name == "openssl")'
```

`cel.bind(name, init, body)` follows the same rule: `name` is in scope only in
`body`, and `init` is checked like any other expression, since cel-js evaluates
it outside the binding. `cel` is accepted only as the receiver of a
three-argument `cel.bind` whose first argument is a name; any other use of `cel`
is an unknown field.

## Catalog

A SQLite metadata catalog, `_catalog.db`, backs query performance. It lives in
the local-tier `data/` directory (`.swamp/data/_catalog.db` by default), never
the datastore tier. `catalogDbPath` in
`src/infrastructure/persistence/repository_factory.ts` resolves it via
`localPath("data")`. It uses `node:sqlite`, which is built into the Deno
runtime.

The catalog has one row per artifact version, with an `is_latest` column
marking the current version. It holds every query record metadata field except
`attributes`.

### Schema

```sql
CREATE TABLE catalog (
  namespace       TEXT NOT NULL DEFAULT '',
  type_normalized TEXT NOT NULL,
  model_id        TEXT NOT NULL,
  data_name       TEXT NOT NULL,
  id              TEXT NOT NULL,
  version         INTEGER NOT NULL,
  is_latest       INTEGER NOT NULL DEFAULT 1,
  is_step_latest  INTEGER NOT NULL DEFAULT 1,
  model_name      TEXT NOT NULL,
  spec_name       TEXT NOT NULL DEFAULT '',
  data_type       TEXT NOT NULL DEFAULT '',
  content_type    TEXT NOT NULL DEFAULT '',
  lifetime        TEXT NOT NULL DEFAULT '',
  garbage_collection TEXT NOT NULL DEFAULT '',
  lifecycle       TEXT NOT NULL DEFAULT '',
  owner_type      TEXT NOT NULL DEFAULT '',
  streaming       INTEGER NOT NULL DEFAULT 0,
  size            INTEGER NOT NULL DEFAULT 0,
  created_at      TEXT NOT NULL,
  tags            TEXT NOT NULL DEFAULT '{}',
  owner_ref       TEXT NOT NULL DEFAULT '',
  workflow_run_id TEXT NOT NULL DEFAULT '',
  workflow_name   TEXT NOT NULL DEFAULT '',
  job_name        TEXT NOT NULL DEFAULT '',
  step_name       TEXT NOT NULL DEFAULT '',
  source          TEXT NOT NULL DEFAULT '',
  is_pending      INTEGER NOT NULL DEFAULT 0,
  pending_pid     INTEGER NOT NULL DEFAULT 0,
  pending_host    TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (namespace, type_normalized, model_id, data_name, version)
);

CREATE INDEX idx_catalog_model_name      ON catalog(model_name);
CREATE INDEX idx_catalog_spec_name       ON catalog(spec_name);
CREATE INDEX idx_catalog_data_type       ON catalog(data_type);
CREATE INDEX idx_catalog_created_at      ON catalog(created_at);
CREATE INDEX idx_catalog_workflow_run_id ON catalog(workflow_run_id);
CREATE INDEX idx_catalog_step_name       ON catalog(step_name);
CREATE INDEX idx_namespace               ON catalog(namespace);
CREATE INDEX idx_catalog_is_latest       ON catalog(namespace, type_normalized, model_id, data_name, is_latest);
CREATE INDEX idx_catalog_latest_lookup   ON catalog(model_name, data_name, is_latest, namespace);
CREATE INDEX idx_catalog_step_latest     ON catalog(model_name, is_step_latest);
CREATE INDEX idx_catalog_model_id         ON catalog(model_id);

CREATE TABLE catalog_renames (
  namespace       TEXT NOT NULL DEFAULT '',
  type_normalized TEXT NOT NULL,
  model_id        TEXT NOT NULL,
  data_name       TEXT NOT NULL,
  renamed_to      TEXT NOT NULL,
  PRIMARY KEY (namespace, type_normalized, model_id, data_name)
);

CREATE INDEX idx_catalog_renames_name ON catalog_renames(data_name);

CREATE TABLE catalog_meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
```

`catalog_meta` holds a `schema_version` key. When the version changes, or the
catalog table is missing or lacks a column the current schema defines
(processes on different versions racing on one file can record the new version
over an old or dropped table), the `catalog` and `catalog_renames` tables are
dropped and rebuilt by self-healing backfill on the next query.

Content is not stored in the catalog. It stays on disk in the existing
versioned file layout.

### Write-Through Updates

Every mutation in `UnifiedDataRepository` updates the catalog inline:

| Repository Method | Catalog Operation |
| --- | --- |
| `save()` | `upsertNewVersion`: full row for the new version, size, createdAt (no checksum column) |
| `append()` | `upsertNewVersion`: full row for the appended version |
| `delete()` | Remove row, or update version if only one version deleted |
| `rename()` | Remove the old name's rows, insert the new row, record a rename forward |
| `finalizeVersion()` | Upsert row |
| `removeLatestMarker()` | Remove row |
| `collectGarbage()` | Update version or remove row |

Every row carries its version's `Data.lifecycle` in the `lifecycle` column, so
the deletion marker a `kind: delete` method saves is a `deleted` row whether
write-through or a backfill indexed it. A catalog export written before the column existed
pulls as `""` (unknown) rather than `active`, because such exports can hold
deletion markers too.

`UnifiedDataRepository` is an interface (in `repositories.ts`). The concrete
`FileSystemUnifiedDataRepository` requires a `CatalogStore` constructor
parameter. Every repository instance keeps the catalog consistent through
write-through. Build one
from a repo directory with `createCatalogStore()` from `repository_factory.ts`.

### Population Strategy

The catalog fills incrementally:

1. **Write-through**: every data mutation upserts or removes a catalog row, so
   new data is queryable at once.
2. **Scoped backfill**: `getLatestRecord()` uses a three-tier lookup that
   avoids the full `findAllGlobal()` walk. It first tries the indexed SQL
   lookup (O(1); catches write-through rows). If the catalog is not populated
   and the row is missing or stale, it walks the filesystem for only the
   requested `(modelName, dataName)` pair, upserts matching rows, and retries.
   Scoped backfill does not set the `populated` flag.
3. **Full backfill on first query or search**: the first call to
   `DataQueryService.query()` or `ensurePopulated()` (used by `data search`)
   on an unpopulated catalog runs a one-time `findAllGlobal()`. It commits
   every row found and sets a `populated` flag in the `catalog_meta` table.
   After that, both `data search` and `data query` use the catalog;
   `data search` iterates `is_latest` rows directly instead of re-walking the
   filesystem.
4. **Self-healing**: if `_catalog.db` is deleted or corrupted, the next query
   triggers a backfill.
5. **Behavior refresh after a lock pull**: when a step's lock pull in serve was
   scoped to its behavior on a datastore declaring `scopedPullConfined` (see
   [datastores](datastores.md)) and changed files,
   `DataQueryService.refreshModels` re-reads only that behavior from disk and
   `CatalogStore.replaceModelRows` swaps its rows and rename forwards in one
   transaction, keeping the `populated` flag and the generation, so the next
   worker query does not wait for a full backfill. A pull that was not confined
   or did not count its files, a catalog that is not populated (a backfill in
   flight may have walked the disk before the pull, and only an invalidation's
   generation bump rejects it), or a refresh that fails invalidates the whole
   catalog instead. A runtime-data poll that pulled files still invalidates the
   whole catalog, since its pull reports a count, not the paths it changed;
   item 6 keeps serve's `data.query` from waiting on the rebuild that follows.
6. **Stale reads while a rebuild walks**: a caller that passes
   `allowStaleCatalog` (`EnsurePopulatedOptions.allowStale` for
   `ensurePopulated`) does not wait for the backfill when the catalog is
   unpopulated but was populated before. It starts a walk if none is in flight
   (an overtaken one counts, since it still upserts what it walked) and reads
   the rows already stored. Serve's `data.query` handler, and the MCP
   `data_query` tool through it, are the only callers: a pull from another
   checkout invalidates the catalog, and their reads would otherwise all stall
   for one full walk. Every other read still waits: token, grant, delegation,
   integration and worker lookups, so a revocation pulled from another instance
   is seen before they answer; CEL `data.query` in run expressions; `data
   search`, whose listing applies no stale-row filter; reports; GC; and every
   CLI command. "Populated before" is the `populated_once` key in
   `catalog_meta`, which holds the generation a population completed at; it
   counts only while it names the current generation. `markPopulated` sets it,
   and only this store's own invalidations and row clears carry it to the next
   generation, so an invalidation by another connection in between, or by a
   binary that predates the key (whose namespace migration knows nothing of it),
   leaves it behind and reads wait until the next population. `invalidate({
   rowsMoved: true })` drops it: serve's datastore setup and the CLI's namespace
   migration call it because the rows then name paths that no longer hold them.
   A schema rebuild that drops the table clears it too. So a catalog that never
   held a complete walk, or whose rows moved, is never read stale. After a
   stale-started walk fails, the next read on any service of the catalog waits
   for its own walk, so a failure that persists reaches the caller instead of
   leaving it on old rows. A stale reader sees data another checkout pushed once
   the walk commits it; serve's own writes are visible at once through
   write-through. `DataQueryService.stopBackfills()` aborts the walks of every
   service on the catalog (between model directories on disk, between model
   types and between the chunk transactions of the commit and the latest-flag
   pass) and refuses new ones, so a stale read after it starts no walk and a
   read that waits fails. Serve calls it before it closes the catalog and waits
   at most 2 s, so one large model still walking cannot take the time of the
   stages after it, such as the closing v3 replication sync; an aborted walk
   writes nothing at its next check. A walk a stale reader starts roots its own
   trace, since the reader replies before it ends. While a rebuild runs, a read
   answered stale first yields the event loop for at least one turn, and for as
   long as the last one ran up to 50 ms: the walk is thousands of small file
   reads, and back-to-back queries would otherwise take the loop between every
   one of them and stretch a sub-second rebuild past thirty seconds. Reads are
   not serialized, so a slow one holds no other back, and a read that waits for
   the walk is never paced.
   One gap is accepted: when a pull both adds a record's new version and
   removes its old version's file, a stale read drops the old row as absent
   and returns no version of that record until the walk commits the new one.

Every backfill path — full, scoped, and the unpopulated latest-marker refresh —
indexes what `save()` write-through indexes, so a rebuilt catalog matches a live
one (swamp-club#3698). A deletion marker (`lifecycle: deleted`, written by a
`delete`-kind method) is a version like any other: its name keeps its history
and the marker is the latest row. Only rename markers are skipped; the rename
forwards below project them. `swamp doctor datastores` counts the same records
on disk, so a repaired catalog passes its completeness check.

A full backfill indexes a name's versions up to the one its latest marker
names. The marker is where a save publishes: it only moves forward, and delete,
rename and GC remove the versions above it when they lower it. A version
directory above the marker is a save that died before moving it (metadata.yaml
written, raw not) or a write still in flight, which publishes its own row
through write-through. Leaving those out keeps a rebuilt catalog in agreement
with reads through the marker (swamp-club#4134). A repository without a marker
falls back to its highest version, so every version is indexed there.

Full backfill upserts instead of replacing. It commits through
`bulkUpsert()`, which uses `INSERT OR REPLACE` with no preceding `DELETE`.
The rows are gathered first, then committed in chunks of about 1000 rows cut
only between data names, each its own transaction, with a yield to the event
loop between chunks. Each chunk recomputes its names' latest flags against the
rows already stored, in the same transaction
(`CatalogStore.upsertNamesRecomputingFlags`), so a reader that does not wait for
the rebuild (another process, or a service on another data repository) never
sees two latest rows for one name. The latest-flag pass
(`enforceUniqueLatestInChunks`) then runs in chunks the same way. The catalog is
marked populated only after the last chunk, so a part-rebuilt catalog still
reads as unpopulated. Every `DataQueryService` on one catalog and data
repository shares the backfill in flight, so the queries that find the catalog
unpopulated walk the disk once between them; a backfill an invalidation
overtook is not joined by a caller that waits, since it cannot mark the catalog
populated (swamp-club#4767), though a stale reader (item 6) joins it rather
than starting a second walk. The population a caller waits on is traced:
`swamp.data.catalog.populate` names its role (`ran`, `joined` or `stale`), and
its `swamp.data.catalog.backfill` child carries the records walked, rows
committed, per-phase durations and outcome (`populated`, `overtaken`,
`aborted` or `failed`).
Rows the walk finds are added or updated; rows it cannot see are left alone.
This is critical for `hydrationStrategy: lazy`, where the local cache is
incomplete on purpose: data lives in the remote datastore and is fetched on
demand. Under the old destructive replace, a walk gap meant data loss in the
catalog. Under additive upsert, a walk gap does nothing to the rows it misses.

Rows a pull deleted are the exception. Before it commits, a full backfill
removes its namespace's published rows that the walk did not produce and whose
`metadata.yaml` is not on disk (a stat that fails for any reason but NotFound
keeps the row). It removes such a row only in two cases. The first is a row
above its name's latest marker, which the walk read, on any cache: the marker
only moves forward, and delete, rename and GC lower it only after removing the
versions above. The second is any such row when the local cache is complete
(`DataQueryService` option `localCacheComplete`). `repo_context` treats a
custom datastore configured with `hydrationStrategy: lazy` as incomplete,
unless its sync service is available and has neither `hydrateFile` nor the
`lazyHydration` capability. Every other datastore counts as complete. Without
the removal, a peer's catalog kept the deleted versions after a pull. Queries
returned them as rows with no file, and a data item written again under the
same model id (a behavior rewriting data `data delete` removed, or a
re-registered integration) stayed hidden behind the stale highest version
(swamp-club#5475).

`CatalogStore.removeVanishedRows` re-checks each row inside its write
transaction. The row must still be published (a deferred write's pending row is
never removed), must still carry the id selected (so a save that reused the
version number is kept), and must still have no metadata. It then recomputes
the touched names' latest flags and leaves the generation, the populated flag
and rename forwards alone. The full backfill removes in name-aligned slices, as
it commits. `refreshTypes`, which serve's access and integration pollers use on
a populated catalog, removes and upserts in one transaction
(`removeVanishedAndUpsert`). A behavior refresh after a lock pull already
replaces that behavior's rows (`replaceModelRows`).

The cost is that rows whose files were moved or removed by hand (a behavior
type moved to another namespace, say) outlive any backfill, and queries return
them next to the moved data. `swamp doctor datastores` reports them as catalog
surplus, and `--repair` removes them; that is the supported reindex
(swamp-club#4502, see the doctor entry in [datastores](datastores.md)).

#### Former namespaces

A backfill, the vanished-row removal, stale-row filtering and doctor all read
only the repository's own namespace. So when that namespace changes (`namespace
migrate`, `namespace unset --migrate`, or a pulled `.swamp.yaml` in another
checkout), nothing they do reaches the rows recorded under the old one. Queries
returned those rows next to the rebuilt ones (swamp-club#6571).

On format 2 every published row therefore belongs to the repository's own
namespace or to one that `datastore catalog pull` recorded (the
`foreign_synced:<namespace>` key in `catalog_meta`). Any other namespace is a
**former namespace**. `createCatalogStore` enforces this on every open that has
a datastore resolver, through `CatalogStore.dropFormerNamespaces`:

- Finding former namespaces costs one index seek per namespace, and a catalog
  without any is not written.
- The first transaction invalidates the catalog with `rowsMoved` and deletes
  their rename forwards. Their rows then go in batches of `DROP_BATCH_ROWS`, so
  other processes never wait long for the write lock. If the command is killed
  part-way, the next open finishes the job.
- Only index rows go, never data files. The next read rebuilds the own
  namespace from disk.
- The own namespace's pull entry is deleted, so its rows do not pass as pulled
  ones after a later change.
- A pending row is kept, since the process writing it may still be running
  under the old namespace. If that process died, the row stays, and only a
  query that opens history can return it.
- A catalog that is read-only, or that another process keeps locked past
  `BUSY_TIMEOUT_MS`, opens with the rows still there and logs a warning. A later
  open drops them.
- A process started before the change, such as a running `serve`, keeps the old
  namespace and can write its rows back. Each new command drops them again until
  that process restarts.

A v3 catalog is never touched: it holds other namespaces' rows from the commit
log, with no pull entry.

### Rename Forwards

`catalog_renames` projects the rename markers `data rename` writes on the old
name (`lifecycle: deleted`, `renamedTo`), so a query can follow them the way
an unversioned `findByName` does (swamp-club#2968). The old name's rows leave
`catalog`; only the forward remains.

- **Write-through**: `rename()` records the forward once the rename's files
  are written; a failed catalog write only logs, since the next backfill
  restores it. `upsertNewVersion` (every runtime write) deletes the forward from
  the name it writes, so writing the old name again ends the forward.
- **Backfill**: the `findAllGlobal` walk reports each rename marker it follows
  past (`FindAllGlobalOptions.renames`), and backfill merges them
  (`mergeRenames`). Like catalog rows, forwards are never deleted by a backfill:
  a walk with gaps (lazy hydration) must not drop a forward it could not see.
- **Delete**: the repository's `catalogRemove` drops the forward of the name it
  removes (delete, expiry). Deleting an older version while the rename marker
  stays latest keeps the forward and adds no catalog row for the marker.
- **Query**: when the predicate does not open history and has a top-level `name
  == "<literal>"` conjunct, the catalog nominates the behaviors with a forward
  from the literal, and each hop is then read from the name's latest marker on
  disk — the same read as an unversioned `findByName` — for at most 5 hops,
  never revisiting a name. A forward that a later write or delete ended, here or
  on another machine, therefore matches nothing, and a chain the catalog only
  partly knows is still followed to its end. Rows the chain ends at are
  evaluated with `name` overlaid to the literal; the returned record keeps its
  real name, and the caller's `include` filter still applies. A row still under
  the old name in a behavior whose forward is confirmed (left by a sync or a
  failed catalog write) is not returned: the marker shows it is not the latest
  version. A behavior whose marker cannot be read is skipped (logged at debug),
  not the query.
- **Not followed**: versioned or `isLatest` predicates (as `data get --version`
  does not follow), `name in [...]` or a name test under `||` or `!`, and
  renames in other namespaces: `.catalog-export.json` carries rows, not
  forwards.

### Stale-Row Filtering

`DataQueryService` accepts a `filterStaleRows` option. When it is on, the query
hydration loop calls `Deno.statSync` on each row's `raw` content file and drops
rows whose file is absent. This catches rows orphaned by a behavior retype (type
field changed, UUID kept): the data moves to a new type directory and the old
catalog row goes stale.

`filterStaleRows` must be **disabled** for remote datastores (S3/GCS), where
content may not be hydrated into the local cache yet. There, a missing `raw`
file means "not yet downloaded", not "stale". The repo-context composition root
sets `filterStaleRows: !isCustomDatastoreConfig(...)`.

The trade-off is that the catalog can collect orphaned rows for data deleted or
renamed outside the write-through path (e.g. manual file deletion).
Write-through handles normal deletes and renames. For full reconciliation,
`swamp doctor datastores --repair -y` removes `_catalog.db` and the next query
rebuilds it from scratch. That rebuild also clears foreign-namespace rows
fetched by `swamp datastore catalog pull`. Those rows describe data that is not
on local disk, so a local walk cannot recreate them; re-pull to restore them.

### Unreadable Versions

An unclean shutdown of a v2 write that was not synced (the `durable` setting is
off, see [datastores.md](datastores.md#filesystem)) can keep the rename, the
`latest` marker and the catalog row but lose the bytes. The version is then
published with an empty `metadata.yaml` and `raw`: a query returns its row with
`content: {}`, and `data get` reports it not found (swamp-club#3955).

A version is **published** when it has a catalog row that is not pending, or
when the data name's `latest` marker names it. Directory order is not used. A
published version is **unreadable** when its directory is gone, its
`metadata.yaml` is missing, empty or does not parse, its `raw` is missing, or
`raw` is shorter than the size `metadata.yaml` records. A save in flight, or a
pending deferred write, is not published, so it is never unreadable.
`src/domain/data/unreadable_data_version.ts` names these concepts.

- **Reads warn.** On a v2 repository whose files are all local (no hydrate hook,
  not v3), `FileSystemUnifiedDataRepository` warns once per version per process
  when a read reaches a published unreadable version: `findByName` on an empty
  `metadata.yaml`, `getContent`/`getContentSync` on a missing `raw` whose
  metadata is there, or an empty `raw` whose catalog row records content, and
  `isContentAcceptedSync` on a `raw` shorter than the row's size. The answer is
  unchanged: the warning goes through LogTape, which `--json` mode silences.
- **Doctor reports.** `swamp doctor datastores` on a format 2 filesystem
  datastore runs the `unreadable_versions` check
  (`scanUnreadableVersions` in `unreadable_data_versions.ts`). It walks every
  data name on disk together with the non-pending catalog rows of those names in
  the repo's namespace (`CatalogStore.versionKeys`), and inspects each published
  version. A catalog name whose name directory is gone is catalog surplus,
  which the completeness check reports and repairs instead (swamp-club#4502).
  An empty or unparseable marker is its own finding (`marker_unreadable`). The
  check runs before the completeness check, and the versions it reports are not
  warned about again when that walk reads them.
- **Repair rolls back.** `swamp doctor datastores --repair` runs
  `repairUnreadableVersions` before the catalog repair. The preview lists, per
  record, the versions to remove and the version left as latest. With `-y` it
  takes the affected models' locks, scans again under them, and rolls each
  record back with `rollBackToReadable`. That removes each unreadable version
  highest first through the repository's single-version `delete`, which drops
  the catalog row, recomputes `is_latest` and `is_step_latest`, and moves the
  marker to the highest version left on disk. That version can be a save that
  crashed before it was published, and `delete` writes a catalog row for it, so
  any row the deletes added is dropped again and the flags recomputed. The
  marker is then pointed at the highest readable promoted version at or below
  the highest version published before the rollback (the highest non-pending
  row, or the marker's version), so a complete crashed save is never chosen;
  that version gets a catalog row if it has none. A record with no version left
  on disk is removed. One left with only unpublished versions has its marker set
  to `NO_PROMOTED_VERSION` and reads as absent. A version that became readable
  again before the locks were taken is kept.
- **Salvage comes first.** With `--salvage`, each version the rollback is about
  to remove whose `raw` holds bytes (`rawSurvives` on the finding) is copied
  aside with a manifest and its number held, through the same code as the v2
  index damage repair (`salvageUnreadableV2Versions`). The versions are taken
  from the scan under the locks, and a copy that fails leaves the record as it
  was. Without the flag the preview counts the raws that would go.

### Remote Datastores (S3)

The catalog is local-only. It lives in the local cache directory and is
excluded from sync, so it is never pushed to or pulled from S3.

After a `pullChanged()` that reports work, core sets `synced = true` and the
caller invalidates the catalog (`catalogStore.invalidate()`). The access,
integration and delegation pollers are the exception: they pull only their own
record types, so they refresh those types' rows (`DataQueryService.refreshTypes`,
additive like a backfill) and keep the catalog populated. The refresh writes its
rows and recomputes each touched name's latest flags in one transaction, so a
reader never sees two latest rows for one name. The next query
then backfills from the freshly pulled cache (`src/cli/repo_context.ts`
`acquireModelLocks`). There is no incremental row-level update from a pull
diff: `pullChanged()` returns `Promise<number | void>`, not a structured diff.

On cold start (new machine, empty cache), the initial pull downloads all files.
The catalog doesn't exist yet, so the first query backfills from the pulled
cache.

## Query Execution

Queries run in two phases. SQL pre-filtering narrows the candidate set, then
the full CEL predicate runs on every row SQL returns. CEL is always the
authority on correctness; SQL pushdown is only a performance optimization.

### SQL Pushdown

Before iterating, the query service extracts trivially correct predicates from
the CEL AST and pushes them into SQL WHERE clauses:

| CEL pattern                 | SQL pushdown           | Notes                                                    |
| --------------------------- | ---------------------- | -------------------------------------------------------- |
| implicit `isLatest == true` | `WHERE is_latest = 1`  | When the predicate doesn't reference `version` or `isLatest` |
| implicit, with `latestPerStep` | `WHERE is_step_latest = 1` | `findBySpec`/`findByTag` only; no CEL `isLatest` term |
| implicit, with `specName == "<literal>"` | `SPEC_LATEST_ROWS` (`SPEC_STEP_LATEST_ROWS` with `latestPerStep`) | Spec-latest: a row no newer version of its own spec, nor a newer deletion or rename marker, replaced; replaces the `is_latest` clause when the predicate doesn't reference `version` or `isLatest` |
| `modelName == "<literal>"`  | `WHERE model_name = ?` | Top-level AND conjuncts only; `behaviorName` pushes down the same way |
| `model("<literal>")` | `WHERE type_normalized = ? AND model_id = ?` | Top-level AND conjuncts only, with the resolved definition; `behavior("<literal>")` pushes down the same way |
| `specName == "<literal>"`   | `WHERE spec_name = ?`  | Top-level AND conjuncts only; written `+spec_name = ?` beside a pushed `model_name`, `model_id` or `model()`, so the planner searches that narrower index instead of the low-cardinality spec index |
| `modelType == "<literal>"` | `WHERE type_normalized = ?` | Top-level AND conjuncts only; `modelType` is the column value |
| `modelId == "<literal>"` | `WHERE model_id = ?` | Top-level AND conjuncts only |
| `lifecycle == "<literal>"` | `WHERE lifecycle = ?` | Top-level AND conjuncts only; catalog pull stores only `active`, `deleted` or `""`, so the column equals the field |
| `workflowRunId == latestRun("<literal>")` | `WHERE workflow_run_id = ?` | Top-level AND conjuncts only, with the resolved run id; a workflow with no runs matches nothing |
| `workflowRunId == "<literal>"` | `WHERE workflow_run_id = ?` | Top-level AND conjuncts only, in latest and history mode; the field is read from the column |
| `jobName == "<literal>"`, `stepName == "<literal>"` | `WHERE job_name = ?`, `WHERE step_name = ?` | Top-level AND conjuncts only, in latest and history mode; each field is read from its column |
| `name == "<literal>"` | `WHERE data_name = ?` | History mode only (the predicate references `version` or `isLatest`): a latest-only read by name follows rename forwards, so its rows can carry another `data_name` |
| `version == <int literal>` | `WHERE version = ?` | Top-level AND conjuncts only, safe-range int literals; a double literal stays in CEL |
| `tags.type == "<literal>"`, `tags["type"]`, `dataType` | `WHERE data_type = ?` | Top-level AND conjuncts only, non-empty literal; every catalog writer stores the `type` tag or `""` in `data_type`, so the column equals the tag |

All other predicates stay CEL-only and run per row on the narrowed set: OR
expressions, comparisons, tag filters, `attributes` references, and complex
expressions. Future versions may push down more patterns (tag equality via
`json_extract`, comparisons on indexed columns).

A data name's versions may carry several specs, and `isLatest` stays the
name-wide flag, so a spec-latest row of an overwritten spec carries
`isLatest: false`. Every read that names a spec takes the rule: `data query`,
`readModelData`/`queryData`, `data.findBySpec`, serve and MCP queries, and the
CEL `model.<def>.resource|file.<spec>.<name>` map, which the repositories build
with `findSpecLatestForModelSync` (the name-wide latest from disk, plus each
older spec's newest version from the catalog, used only while the catalog knows
the name's latest on disk). Reads by name (`data.latest`, `data get`,
`data list`) and the `data.latest` spec-name hints stay name-wide. Retention
still counts versions per name.

SQL pushdown must return a superset of matching rows. CEL can only narrow,
never widen. If a translation is uncertain, the conjunct stays
in CEL.

### Execution Flow

```
1. Parse predicate into AST
2. Validate field references, then type-check the predicate and select
   in the query's final environment
3. Extract SQL pushdown clauses (isLatest, modelName, specName, modelType,
   modelId, workflowRunId, jobName, stepName and type tag equality, model(),
   and in history mode name and version equality); resolve rename forwards
   for a latest-only `name == "<literal>"`
4. Detect whether the filter or the select expression references
   `attributes` or `content` (referencesAttributes / referencesContent)
5. SELECT * from catalog with WHERE pushdown
   (via rowid keyset pages using stmt.all(), or keyset pages in
   the sort's order for a sorted query; content is never a column, so
   this is metadata only); an async query reads one snapshot of the
   catalog, see below
6. For each row (an async query yields the event loop once a time slice
   has passed, here and between the matches it hydrates):
   a. Project row into query record
   b. If step 4 found a content reference in the filter:
      load content from disk for this row (a non-text row records a
      violation instead, without reading its bytes)
   c. Evaluate full CEL predicate against query record
   d. If true: add to results
   e. If results.length >= limit: stop
7. Raise BinaryContentPredicateError for a violation the caller may read
8. Project: a select that references content or contentEncoding reads and
   encodes each remaining record's bytes
9. Return results
```

Iteration reads pages of 1000 rows with `stmt.all()`, each starting after the
last rowid read (`rowid > ? ORDER BY rowid LIMIT ?`), so rows arrive in bounded
batches. Content loads per row only when needed, and the query stops as soon as
it reaches the limit. A page read is one synchronous call the walk cannot yield
inside, so its cost is what bounds a stall: when SQLite can walk the rows in
rowid order (a whole-catalog scan, or a filter on an index such as the
namespace's), keyset pages cost the same wherever they fall, where
`LIMIT/OFFSET` stepped past every earlier row and made each later page slower.
On the live connection, a write between pages can no longer make a walk skip a
row; a row replaced in between (`INSERT OR REPLACE` gives it a new rowid) is
read again later, which is why the namespace catalog export, applied in order on
import, keeps the newer copy. No caller writes to the catalog while it iterates;
one that did would meet its own rewritten rows again.

A query the predicate cannot narrow walks the whole catalog, so the async path
(`query`, `queryPage`: serve's `data.query`, the CLI and libswamp) does not
hold the event loop for the walk. It reads every page through a
`CatalogReadSnapshot`: a read-only connection to the catalog file inside one
SQLite transaction, so all pages see the catalog as it stood when the query
began. It yields to the event loop whenever 20 ms of matching has passed, so
other serve requests run during a broad query; each yield costs a clamped timer
turn, which is why the slice is not shorter. The snapshot is released when the
rows are read, before hydration, which reads files only.

A single turn between slices is not enough: the walk then holds about 90% of
the loop, and with steady traffic beside it the other requests queue, as any
queue near saturation does (a 1 s tail at about 80 requests a second). So after
a slice the walk keeps yielding while its turns come back late, which means
other work ran in them, and takes its next slice once a turn comes back fast or
once it has yielded for 100 ms in a row. "Fast" is within twice the shortest
turn the process has measured, never under 6 ms: the shortest turn is the
platform timer's floor, so a coarse timer reads as idle, and a walk that starts
under load judges by what earlier quiet moments measured. An idle server pays
nothing extra. Under sustained load a broad query gets at least about a sixth of
the loop, so it can take up to about six times longer and holds its snapshot
that long; two broad walks running together count each other's slices as other
work, so they share the loop unevenly while their combined throughput is kept.

The snapshot is what makes yielding safe. Reading the live connection between
yields could see a replaced row twice (`INSERT OR REPLACE` gives it a new
rowid, so neither offset nor rowid paging is stable) or two latest versions of
one name (a stale read runs beside a rebuild that commits latest flags chunk by
chunk). A query therefore only yields on a snapshot. The store keeps at most 8
snapshot connections open and 2 idle; past the cap, and for an in-memory
catalog (an ephemeral run catalog has no second connection to its database), a
query reads the live connection without yielding, as before, and records
`swamp.data.query.catalog_read: live` on its span. `close()` and `vacuum()`
close every snapshot first; a query whose snapshot closed under it fails with
`CatalogSnapshotClosedError`. Only the row walk reads the snapshot: the rename
forwards, latest runs and model() targets a query resolves first come from the
live store, read in the same turn the snapshot opens.

A parked snapshot changes what a checkpoint may wait for. `checkpoint()` runs
`wal_checkpoint(TRUNCATE)` with no busy timeout: TRUNCATE waits for every
reader to reach the end of the WAL and holds off writers while it waits, and a
snapshot's reader may be parked in serve's thread, which that wait would block,
whether the checkpoint runs on another store in serve (data gc, prune) or in
another process whose wait stalls serve's next write. A checkpoint a reader is
behind copies back what it can and returns.

Overlapping snapshots keep the WAL from restarting: while some snapshot is
always open on an older point of it, no checkpoint can restart it, and it grows
at the write rate for as long as the overlap lasts. The async path therefore
takes its snapshot with `acquireReadSnapshot()`, which drains: once the WAL file
has grown `walDrainBytes` (16 MiB by default, four times SQLite's default
auto-checkpoint) past where the last drain left it while snapshots are open,
new readers wait for the open snapshots to finish, and the last one out runs
the checkpoint, which can then truncate the WAL. Growth is measured from the
last drain rather than from zero because SQLite reuses a restarted WAL file
without shrinking it. If a reader in another process keeps that checkpoint
partial, the baseline moves to the size it left, so the store does not drain in
a loop; it starts at the size of a WAL an earlier run left, and comes down
whenever a checkpoint outside a drain (gc, prune, retention) truncates the WAL,
so the bound does not creep up. `close()` and `vacuum()` end a drain too. The
wait yields, so the event loop stays free; the costs are that a query arriving
during a drain, a narrow one included, waits for up to the longest open broad
query, and that the drain's checkpoint copies the WAL back synchronously on the
turn of the query that releases last. `openReadSnapshot()` is
the synchronous primitive behind it, for the store and its tests only.

`querySync`, which CEL data functions in expressions use, reads the live
connection and never yields.

If neither the predicate nor the projection references `attributes` or
`content`, no content loads at all. Both ASTs are walked for those identifiers
before execution (`src/domain/data/data_query_service.ts`).

## Projection (`--select`)

The `--select` flag takes a second CEL expression. The filter predicate decides
which rows match; the projection decides what to extract from each.

```bash
swamp data query '<filter predicate>' --select '<projection expression>'
```

Both expressions see the same `DataRecord` fields. The filter returns a
boolean; the projection returns any value.

### Output Format by Return Type

The projection's result type sets the output format:

| Projection returns | Log mode | JSON mode |
| --- | --- | --- |
| string / number / bool | One value per line, written verbatim (no markdown rendering) | Array of values |
| map (object) | Table with map keys as headers | Array of objects |
| list (array) | Markdown table with positional numeric headers (`1`, `2`, …) | Array of arrays |
| null | Empty line (scalar) or empty cells (map/list) | `null` in array |

The first non-null result's type decides
(`src/libswamp/data/query.ts` `classifyProjection`). If it is a map, all
results render as a table; if it is a scalar, all render as lines
(`src/presentation/renderers/data_query.ts`).

### Map Key Syntax

CEL map literals need quoted string keys. Bare identifiers resolve as
variables, not key names:

```cel
{"name": name, "status": attributes.status}    ✓ correct
{name: name, status: attributes.status}         ✗ wrong — "name" resolves as variable
```

### Examples

**Scalar projection**: one value per row, pipe-friendly:

```bash
$ swamp data query 'modelName == "ingest"' --select 'name'

episode-001
episode-002
episode-003
```

**String expression**: formatted output:

```bash
$ swamp data query 'specName == "result"' \
    --select 'modelName + "/" + name + " v" + string(version)'

ingest/episode-001 v3
ingest/episode-002 v1
scanner/scan-result v7
```

**Map projection**: a table with custom columns:

```bash
$ swamp data query 'modelName == "ingest"' \
    --select '{"name": name, "status": attributes.status, "v": version}'

name             status    v
───────────────  ────────  ──
episode-001      failed     3
episode-002      ok         1
episode-003      failed     5
```

The map keys become column headers. This is the main way to build custom
views: pick the fields you want and name them.

With `--json`, map projections produce a JSON array of objects:

```bash
$ swamp data query 'modelName == "ingest"' \
    --select '{"name": name, "status": attributes.status}' --json

[
  {"name": "episode-001", "status": "failed"},
  {"name": "episode-002", "status": "ok"}
]
```

**Nested map projection**: complex structures as table values:

```bash
$ swamp data query 'modelName == "scanner"' \
    --select '{"name": name, "system": {"kernel": attributes.kernel, "arch": attributes.arch}}'

name             system
───────────────  ─────────────────────────────────────────
ip-172-31-12     `{"kernel":"6.1.161-183","arch":"x86_64"}`
ip-10-0-3-42     `{"kernel":"6.1.161-183","arch":"arm64"}`
```

Complex values (objects, arrays) in table cells render as inline JSON code
spans. Any object-valued projection counts as a map and renders as a table;
log output has no pretty-printed JSON block mode. To dump whole objects, use
`--json`:

**Bare attributes**: dump content from matching records:

```bash
$ swamp data query 'modelName == "ingest" && specName == "result"' \
    --select 'attributes' --json

[
  { "status": "failed", "errorCode": "TIMEOUT", "retries": 3 },
  { "status": "ok", "processedCount": 142 }
]
```

In log mode the same projection renders as a table whose columns are the keys
of the first non-null record.

**Conditional projection:**

```bash
$ swamp data query 'specName == "result"' \
    --select 'attributes.status == "failed" ? "FAIL " + name : "ok   " + name'

FAIL episode-001
ok   episode-002
FAIL episode-003
```

**List projection**: positional columns with numeric headers:

```bash
$ swamp data query 'tags.env == "prod"' \
    --select '[name, modelName, string(size)]'

1            2         3
───────────  ────────  ────
episode-001  ingest    1234
episode-002  ingest    890
config       platform  45
```

### Default (no `--select`)

Without `--select`, the CLI renders a Cliffy `Table` (not markdown) with fixed
columns `name`, `modelName`, `specName`, `dataType`, `version`, `size`. A
`namespace` column is added in front when any result has a non-empty namespace
(`src/presentation/renderers/data_query.ts` `renderDefaultTable`).

### Interaction with Other Flags

`--select` composes with `--json`, which renders projected values as JSON
instead of human-readable text. It also composes with `--limit`: the limit
applies to matched rows, the projection to output.

### Sorting and paging (`--sort`, `--cursor`)

`--sort <field>[:asc|desc]` (the `sort: { field, direction }` request field)
orders the matches by `createdAt`, `tags.<key>` or `size`, ascending unless
told otherwise (swamp-club#4177). `createdAt` and tags compare as strings in
SQL, so ISO 8601 UTC times sort in time order; a row without the tag sorts as
the empty string, last when descending. `size` sorts on the byte count
zero-padded to 20 digits, so it orders numerically and its cursor key stays a
string; `--select` naming only catalog fields with `--sort size:desc` lists the
largest items without reading any content. Ties break on the item identity
(namespace, model type, model id, data name, version) in the same direction, so
the order is total and the same on every copy of the catalog: catalog rowids
differ between a serve leader and a follower, so they are never part of it. The
tag key is letters, digits, `.`, `_` or `-`. Sorting by a field inside the
record body is not supported: every page would read every body.

A sorted page that filled its limit returns `nextCursor`. Passing it back as
`--cursor` (the `cursor` request field) with the same sort returns the rows
after the page's last row. The cursor is keyset, not offset: base64url JSON of
the sort and the last row's sort value and identity, nothing else, built from
the catalog row of the last record the caller was returned. A cursor for a
different sort, a malformed one, or a cursor without a sort is refused. A row
written between pages appears on a later page only if it sorts after the
cursor; a new version that sorts before it (a newer `createdAt` under a
descending sort) is seen when page 1 is read again. Rows that do not change are
never skipped or repeated.

Read access is applied as for any query: the service's `include` runs before
the limit, so a page is filled with readable rows only and the cursor names a
row the caller was given. A hand-built cursor only moves where the page starts;
every row it returns still passes `include`. A sorted query is always bounded:
the libswamp generator caps one with no limit at `MAX_QUERY_RESULTS` (10,000),
and serve applies its default limit as for any query.

`CatalogStore.iterateSorted` reads the sorted rows in internal pages, each
starting after the previous page's last row, so no page re-sorts the rows
before it. Pages double from 1,000 rows up to 16,000, so a predicate that
rejects most rows SQL returns takes a logarithmic number of scans to read far
into a large catalog, not one scan per 1,000 rows. A row whose `tags` is not
valid JSON sorts as the empty string rather than failing the query. It reads metadata columns only, so a sort over tags or `createdAt`
with a metadata-only predicate and `select` loads no body. `createdAt` uses the
`created_at` index; a tag sort extracts the tag from the `tags` column and is
not indexed, so its cost grows with the rows the SQL pushdown leaves. A
`tags.type` equality, which pushes down to `data_type`, keeps that set to one
data type. `--sort` and `--cursor` conflict with `--single`, and `--cursor`
requires `--sort`. Log mode prints the cursor as a next-page hint;
`--json` output carries `nextCursor`. The CEL `data.query()` accessor and the
workflow-run composite query service take no sort: merging two sorted stores
into one keyset order is not supported.

### Single result (`--single`)

`--single` requires exactly one match. The libswamp generator queries without
a limit and yields `QUERY_NO_MATCH` or `QUERY_MULTIPLE_MATCHES` instead of
`completed` otherwise, so the command exits non-zero. It does not query with a
limit of 2: an unfiltered query applies its limit before stale catalog rows are
dropped, so two scanned rows could leave one live match and hide a second. With `--json` the renderer prints the one record (the object the
envelope would carry as `results[0]`) or its projected value bare, without the
`{results, total, limited}` envelope; log output is unchanged. `--single`
conflicts with `--limit` and requires a predicate. Over `--server` the client
sends `limit: 2` and applies the same `requireSingleResult` check to the
records in the response, so the `data.query` protocol is unchanged. The limit is
safe there because the server filters by read access, and a filtered query
keeps matching until enough rows survive the stale-row check.

### Implementation

Projection is a domain/application concern. `DataQueryService` still returns
`DataRecord[]`, but accepts a `select` option so it loads
`attributes`/`content` from disk when the projection references them (content
in the projection step, after `include`; see [Binary content](#binary-content)). The
libswamp generator evaluates the projection on each result, classifies the
output shape, and yields typed events. On the `--select` path the renderer
writes scalar projections verbatim, one per line (objects as indented JSON), so
content such as base64 file data reaches stdout unchanged at any size; map and
list projections become a markdown table passed through
`renderMarkdownToTerminal()`, unless a cell is nested or longer than 1 MiB, or
a map row is not a record: then every row prints as a value, objects as
indented JSON, since no table holds it. The default path (no `--select`) builds
a Cliffy `Table` directly. Over `--server` the CLI asks for the reply in parts
(see `data.query` in parts in [serve](../primitives/serve.md)), so a remote
result is no more bounded by V8's maximum string length than a local one.

## Usage

### CLI

```bash
swamp data query 'modelName == "ingest" && specName == "result"'
swamp data query 'tags.env == "prod" && size > 1048576'
swamp data query 'attributes.status == "failed"' --limit 10
swamp data query 'modelName == "scanner"' --json
swamp data query 'modelName == "ingest"' --select 'name'
swamp data query 'specName == "result"' --select '{"name": name, "err": attributes.errorCode}'
swamp data query 'tags.type == "agent-session"' --select 'tags' --sort tags.startedAt:desc --limit 50
```

### CEL Expressions

`data.query()` takes a predicate and an optional projection expression. Without
a projection it returns `DataRecord[]`; with one, it returns the projected
values directly.

```yaml
attributes:
  # Query returns DataRecord[]
  results: ${data.query('modelName == "ingest" && specName == "result"')}

  # With projection — returns projected values directly
  names: ${data.query('modelName == "ingest"', 'name')}

  # Project a custom object per record
  summary: ${data.query('specName == "result"', '{"name": name, "status": attributes.status}')}

  # Without projection — use .map() for the same effect
  names2: ${data.query('tags.team == "platform"').map(r, r.name)}

  # Check existence
  hasData: ${size(data.query('modelName == "config" && name == "active"')) > 0}
```

Results without projection are interchangeable with `data.latest()`,
`data.findBySpec()`, etc.

### Extension Methods

`context.queryData()` takes the same two arguments:

```typescript
// Without projection — returns DataRecord[]
const results = await context.queryData!(
  'modelName == "upstream" && tags.env == "prod"'
);
for (const record of results) {
  const { hostname, os } = record.attributes;
}

// With projection — returns projected values
const names = await context.queryData!(
  'modelName == "scanner"',
  'name'
);
// names is string[]
```

## Architecture

`CatalogStore` is an infrastructure component wrapping `node:sqlite`
(`src/infrastructure/persistence/catalog_store.ts`). It exposes:

- row writes: `upsert`, `upsertNewVersion`, `bulkUpsert`, `bulkUpsertForeign`
- removal: `remove`, `removeVersion`, `bulkRemoveVersions`
- reads: `iterate`, `iterateFiltered`, `findLatestRow`,
  `findLatestRowsBySpecName`, `count`, `distinctValues`,
  `distinctTagKeys`/`distinctTagValues`
- population management: `isPopulated`, `markPopulated`, `invalidate`
- maintenance: `checkpoint`, `vacuum`

`DataQueryService` is a domain service that owns the query lifecycle: catalog
population, AST validation, row iteration, content loading, and CEL evaluation.

```
CLI / CEL / Extension method
         │
    DataQueryService (domain)
         │
    ┌────┴────┐
    │         │
CatalogStore  CelEvaluator
(node:sqlite) (existing)
    │
    │         UnifiedDataRepository
    │              │
    │         content loading
    │         (lazy, per-row)
    │
    └── write-through updates from UnifiedDataRepository mutations
```

Both `CatalogStore` and `DataQueryService` are wired through
`RepositoryContext` via `createRepositoryContext()`.

## Ephemeral Data

Data with `lifetime: "ephemeral"` lives only in memory for the length of a
workflow run or method run. It uses a parallel in-memory stack:

- **`InMemoryUnifiedDataRepository`**: `Map`-based storage with no disk I/O.
  `allocateVersion` creates a temp file for `DataWriter` compatibility;
  `finalizeVersion` reads it into memory and deletes it.
- **`:memory:` `CatalogStore`**: a separate SQLite instance so queries work
  transparently. It is marked pre-populated to skip filesystem backfill.
- **`CompositeUnifiedDataRepository`**: wraps the filesystem and in-memory
  repos. Writes route by `data.lifetime === "ephemeral"`. Reads check
  ephemeral first, then persistent, so `data.latest()` resolves transparently.
  Content is read by name and version, and the two stores number versions
  apart, so `findSpecLatestForModelSync` takes none of the persistent store's
  versions of a name the ephemeral store holds.
- **`CompositeDataQueryService`**: merges query results from both catalogs,
  with deduplication.

### Lifecycle scoping

Each execution creates the ephemeral store at the start and disposes it in the
`finally` block:

- **Workflow runs**: `workflowRun()` creates the store and passes it through
  `createExecutionService` → `WorkflowExecutionService` constructor. All steps
  share it, so downstream steps can read upstream ephemeral data.
- **Standalone method runs**: `modelMethodRun()` creates and disposes its own
  store.
- **Workflow resume**: gets a fresh store. Ephemeral data from before suspension
  is lost by design. Use `"workflow"` or `"infinite"` lifetime for data that
  must survive suspension.

### Definition-level overrides

Definitions can override a behavior type's default resource lifetime:

```yaml
resources:
  result:
    lifetime: ephemeral
    garbageCollection: 3
```

These become `dataOutputOverrides` and merge with any workflow step overrides
field by field: each field the step sets wins, and the definition supplies the
rest.

### Remote execution

Each `ActiveDispatch` carries the per-execution composite repo. The data plane
resolves `dispatch.dataRepo` for each worker's reads and writes, so remote
workers reach ephemeral data through the same composite as local steps.
