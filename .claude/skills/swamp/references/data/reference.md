## Query Data

Use `swamp data query` with CEL predicates for filtering and `--select` for
projection. See [references/fields.md](references/fields.md) for all filterable
fields and CEL operators.

```bash
# By behavior
swamp data query 'modelName == "my-model"'

# By type and tags
swamp data query 'dataType == "resource" && tags.env == "prod"'

# With projection — extract specific fields
swamp data query 'modelName == "scanner"' --select '{"name": name, "os": attributes.os}'

# By content
swamp data query 'attributes.status == "failed"' --select 'name'

# History — all versions of a specific data item
swamp data query 'modelName == "my-model" && name == "state" && version >= 0' --select 'version'

# Exactly one match, printed as a bare object (fails on zero or several)
swamp data query 'modelName == "my-model" && name == "state"' --single --json

# Interactive mode — TUI with live autocomplete, no predicate needed
swamp data query
```

`--single` cannot be combined with `--limit` and needs a predicate. Its object
is the same record that `--json` otherwise lists under `results`: the payload is
in `content`, and provenance fields (`workflowRunId`, `stepName`, ...) are
included. Unlike `data get --json` it has no `ownerDefinition`,
`garbageCollection`, `checksum`, `contentPath`, or `contentEncoding`. With
`--select`, a match whose projection fails prints `null`.

A query matches each item's latest version unless the predicate names `version`
or `isLatest`. A predicate with `specName == "<spec>"` matches each item's
newest version of that spec instead, so an item a later run wrote under another
spec still matches, with `isLatest: false`. A delete ends every spec's history.

## List Behavior Data

View all data items for a behavior, grouped by tag type. Shortcut for
`swamp data query 'modelName == "<model>"'`.

```bash
swamp data list my-model --json
```

**Output shape:** Returns `modelId`, `modelName`, `modelType`, `groups` (items
grouped by type tag, each with `id`, `name`, `version`, `size`, `createdAt`),
and `total`. See
[references/output-shapes.md](references/output-shapes.md#list-data) for the
full output shape.

## Get Specific Data

Read one data item with `swamp data query`. `swamp data get` is deprecated: it
still works, but every read warns and prints the equivalent query as
`replacementQuery`.

```bash
# Latest content
swamp data query 'model("my-model") && name == "execution-log"' --select content

# A specific version (naming `version` also searches history)
swamp data query 'model("my-model") && name == "execution-log" && version == 2' --select content

# One field of JSON content
swamp data query 'model("my-model") && name == "state"' --select 'content.status'

# Metadata only (no content): omit --select
swamp data query 'model("my-model") && name == "execution-log"' --json
```

`model("my-model")` takes a behavior name or definition id and resolves it as
`data get` does, so it finds the data after a behavior rename. An unknown
behavior is an error, as in `data get`. `behavior("my-model")` and
`behaviorName` are the same as `model("my-model")` and `modelName`.

**A name several types share** (a federation hub keeps a `swamp/serve-member`
and a `swamp/serve-share` per member, both named after it): `data get`, `list`,
`versions`, `delete` and `rename` refuse the bare name with an error naming the
types, and `model("edge-1")` in a query reads whichever the lookup reaches
first. Choose the type explicitly:

```bash
swamp data query 'modelType == "swamp/serve-share" && modelName == "edge-1"' --json
swamp data get edge-1 <data_name> --behavior-type swamp/serve-share
swamp data delete edge-1 <data_name> --behavior-type swamp/serve-share
```

Serve's data requests take the same choice as `modelType`. On `data list`,
`--behavior-type` is the behavior's type; `--type` still filters by data type
tag.

**Output shape:** `--json` returns
`{"results": [...], "total": N, "limited":
bool}`. With `--select content` each
result is the content (JSON content is the parsed object), so read `results[0]`;
without `--select` each result is the item's metadata record. An empty `results`
array means no such item. The query matches the instance `name` exactly; to
match a spec name use `specName == "<spec>"`. When a `name == "..."` query finds
nothing but data with that spec name exists, the output also carries
`specNameHint.suggestedPredicate`, a verified spec-name predicate keeping the
query's other equalities (log mode prints it as a command);
`specNameHint.otherFiltersDropped` is true when other conditions were left out.

**Binary content:** A `--select` that names `content` returns every byte (a
leading UTF-8 byte-order mark is dropped). When the stored bytes are valid
UTF-8, `content` is the text (or the parsed object for JSON) and
`contentEncoding` is `"utf-8"`. Otherwise (an image, an archive, text that is
not UTF-8) `content` is the base64-encoded bytes and `contentEncoding` is
`"base64"`. Select both, since a binary type can hold valid UTF-8:

```bash
swamp data query 'modelName == "my-model" && name == "logo"' \
  --select '{"content": content, "contentEncoding": contentEncoding}' --json \
  | jq -r '.results[0].content' | base64 -d > logo.png
```

`contentEncoding` exists only in `--select`. `content` is `null` when the bytes
are not on this host (another namespace's item in a shared datastore).

**Content in a predicate is text.** Reading `content` in the predicate on an
item whose `contentType` is not text fails the query, naming the item. Text
types are `text/*`, text-based types such as JSON, YAML, XML and TOML, and
`+json` / `+xml` / `+yaml` types; `; charset=...` is ignored. Guard the
condition with the type, adding the other text types when they should match:
`contentType.startsWith("text/") && content.contains("error")`.

## Workflow-Scoped Data Access

List or read data produced by a workflow run instead of specifying a behavior.

```bash
# List all data from the latest run of a workflow (shows each item's job/step)
swamp data list --workflow test-data-fetch --json

# List data from a specific run
swamp data list --workflow test-data-fetch --run <run_id> --json

# Read one step's output; name the job and step, since several steps can
# write data with the same name
swamp data query 'workflowRunId == "<run_id>" && jobName == "<job>" && stepName == "<step>" && name == "output" && version >= 0' --select content

# The same read from the workflow's latest run, without looking the run id up
swamp data query 'workflowRunId == latestRun("test-data-fetch") && jobName == "<job>" && stepName == "<step>" && name == "output" && version >= 0' --select content
```

`latestRun("<workflow>")` resolves to the workflow's most recent run, the run
`data list --workflow` reads. An unknown workflow is an error; a workflow with
no runs matches nothing. `workflowName == "<w>"` is not the same: it returns
each item's latest version, which can come from different runs. When several
steps wrote the name, the deprecated `swamp data get --workflow` returns the
highest-versioned match (the first step on a tie) and warns with the other
matches.

## View Version History

See all versions of a specific data item. Shortcut for
`swamp data query 'modelName == "<model>" && name == "<name>" && version >= 0'`.

```bash
swamp data versions my-model state --json
```

**Output shape:** Returns `dataName`, `modelId`, `modelName`, `versions` (each
with `version`, `createdAt`, `size`, `checksum`, `isLatest`), and `total`. See
[references/output-shapes.md](references/output-shapes.md#versions) for the full
output shape.

`isLatest` is always the highest version. In a checkout that writes through
serve, work saved offline is renumbered after versions written meanwhile when it
is sent. It is judged only against versions it could not have seen (written by
others after it was queued). If it ran more than 5 minutes after the current
latest it becomes latest; otherwise the current latest is restated as a new
highest version with the same content and the reserved tag `_swamp.restates`
naming the version it copies. A restated version is not new data. A version's
time is the earlier of when serve committed it and its `createdAt`, so a writer
can only make its own version look older, never newer.

## Rename Data

Data instance names are permanent once created — deleting and recreating under a
new name loses version history and breaks any workflows or expressions that
reference the old name. Use `data rename` to non-destructively rename with
backwards-compatible forwarding. The old name becomes a forward reference that
transparently resolves to the new name.

**When to rename:**

- Refactoring naming conventions (e.g., `web-vpc` → `dev-web-vpc`)
- Reorganizing data after a behavior's purpose evolves
- Fixing typos in data names without losing history

**Rename workflow:**

1. **Verify** the new name doesn't already exist:
   ```bash
   swamp data query 'modelName == "my-model" && name == "new-name"' --json
   ```
   `results` should be empty. If it has an entry, the name is taken.
2. **Rename** the data instance:
   ```bash
   swamp data rename my-model old-name new-name
   ```
3. **Confirm** the rename landed:
   ```bash
   swamp data query 'modelName == "my-model" && name == "new-name"' --json
   ```
   Should return `new-name` at version 1.

**What happens:**

1. Latest version of `old-name` is copied to `new-name` (version 1)
2. A tombstone is written on `old-name` with a `renamedTo` forward reference
3. Future latest lookups of `old-name` transparently resolve to `new-name`
4. Historical versions of `old-name` stay on disk but leave the query catalog

**Forward references:**

- `swamp data query 'model("m") && name == "old-name"'` → returns `new-name` (up
  to 5 renames deep). Only a latest read with an exact `name == "..."` term
  follows; adding `version`, `isLatest`, `name in [...]`, or putting the name
  test inside `||` reads `old-name` literally and finds nothing. Renames made in
  another namespace of a shared datastore are not followed.
- `data.latest("model", "old-name")` → resolves to `new-name` automatically
- `data.version("model", "old-name", 2)` → returns null: old-name's versions are
  no longer in the catalog
- `model.<name>.resource.<spec>.<old-name>` → resolves to new name in
  expressions

**Important:** After renaming, update any workflows or behaviors that produce
data under the old name. If a behavior re-runs and writes to the old name, it
will overwrite the forward reference.

## Delete Data

Permanently remove a data artifact from a behavior. The artifact identity is the
`(model, name)` pair — `swamp data delete` operates on that pair, not on
individual versions, unless `--version` is given.

**When to delete:**

- Re-running an `import` or `start` method that's blocked by an existing-state
  guard (e.g., `[NP-E028]`) when you want a clean re-import
- Removing data that was created in error
- Cleaning up after a destructive change to an external resource

**Default semantics:**

- `swamp data delete <model> <name>` — deletes **all versions** of the artifact.
  Prompts `[y/N]` with the exact version count before proceeding.
- `swamp data delete <model> <name> --version 3` — deletes only that single
  version. The artifact's other versions remain.
- `swamp data delete <model> <name> --force` — skips the confirmation prompt.
  Required in scripts, JSON mode, and any non-interactive context.

**Errors are loud, not silent:**

- Missing behavior → `Behavior not found: <ref>`
- Missing artifact → `No data named "<name>" exists for behavior <model>`
- Missing version →
  `Version <V> does not exist for "<name>" (available
  versions: 1, 2, 3)`

```bash
# Full-artifact delete with confirmation prompt
swamp data delete my-server hetzner-state

# Surgical single-version delete
swamp data delete my-server hetzner-state --version 2

# Non-interactive (scripts, automation)
swamp data delete my-server hetzner-state --force --json
```

**Note on rename forwarders:** If `oldName → newName` was renamed, deleting
`newName` leaves the tombstone on `oldName` forwarding to nothing. Lookups via
the forwarded path will return null. Delete the tombstone explicitly with
`swamp data delete <model> oldName` if you want a clean slate.

## Garbage Collection

Clean up expired data and old versions based on lifecycle settings.

**IMPORTANT: Always dry-run first.** GC deletes data permanently. Follow this
workflow:

1. **Preview** what will be deleted:
   ```bash
   swamp data gc --dry-run --json
   ```
2. **Review** the output — verify only expected items appear
3. **Run** the actual GC only after confirming the dry-run output:
   ```bash
   swamp data gc --json
   swamp data gc -f --json  # Skip confirmation prompt
   ```

**Dry-run output shape:** Returns `expiredDataCount` and `expiredData` (each
with `type`, `modelId`, `dataName`, `reason`). See
[references/output-shapes.md](references/output-shapes.md#gc-dry-run) for the
full output shape.

**GC output shape:** Returns `dataEntriesExpired`, `versionsDeleted`,
`bytesReclaimed`, and `expiredEntries`. When specs with different lifetimes
write one data name, each spec expires by its own newest version, older or newer
than the latest: only the expired specs' versions go and the entry carries
`specNames`; the name stays, with a live spec's newest version as latest. See
[references/output-shapes.md](references/output-shapes.md#gc-run) for the full
output shape.

## Accessing Data in Expressions

CEL expressions access behavior data in workflows and behavior inputs.
Functions, examples, and key rules are in
[references/expressions.md](references/expressions.md).

## Data Ownership

Data is owned by the creating behavior — see
[references/data-ownership.md](references/data-ownership.md) for owner fields,
validation rules, and viewing ownership.

## Data Storage

Data is stored in the `.swamp/data/` directory:

```
.swamp/data/{normalized-type}/{model-id}/{data-name}/
  1/
    raw          # Actual data content
    metadata.yaml # Version metadata
  2/
    raw
    metadata.yaml
  latest → 2/    # Symlink to latest version
```

## Related Guides

| Need                       | Guide                                              |
| -------------------------- | -------------------------------------------------- |
| Create/run behaviors       | [behavior](../behavior/guide.md)                   |
| View behavior outputs      | [behavior](../behavior/guide.md) (output commands) |
| Create/run workflows       | [workflow](../workflow/guide.md)                   |
| Repository structure       | [repo](../repo/guide.md)                           |
| Manage secrets             | [vault](../vault/guide.md)                         |
| Understand swamp internals | [troubleshooting](../troubleshooting/guide.md)     |

## References

- **Query fields**: See [references/fields.md](references/fields.md) for the
  complete list of filterable fields, CEL operators, and predicate examples
- **Output shapes**: See
  [references/output-shapes.md](references/output-shapes.md) for JSON output
  examples from all data commands
- **Examples**: See [references/examples.md](references/examples.md) for data
  query patterns, CEL expressions, and GC scenarios
- **Expressions**: See [references/expressions.md](references/expressions.md)
  for CEL expression patterns and the `data.*` namespace shortcut mapping
- **Troubleshooting**: See
  [references/troubleshooting.md](references/troubleshooting.md) for common
  errors and fixes
