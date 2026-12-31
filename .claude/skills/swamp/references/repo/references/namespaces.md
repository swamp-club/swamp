# Datastore Namespaces (Giga-Swamp)

Namespaces partition a shared remote datastore so multiple repos can use the
same bucket/prefix without colliding. Each repo owns a namespace slug; all
runtime data (behavior data, outputs, workflow runs) is written under
`{namespace}/` instead of at the root.

## Why Namespaces Matter

Without namespaces, two repos sharing one datastore prefix both write
`.datastore-index.json` at the same path — the second writer silently clobbers
the first. **Namespacing is required before a second repo joins a shared
datastore.**

## Namespaces and Serve

A serve uses one namespace. If a checkout's `datastore.namespace` differs from
it:

- With `serverAddress` in `.swamp.yaml`, or a v3 checkout that writes through
  serve, the command is refused: "This checkout is set to namespace team-a, but
  the serve at ... uses namespace team-b". Ask the user which side is wrong
  before changing `datastore.namespace` or `serverAddress`, because the choice
  decides whose data the next command changes.
- With `--server` or `--profile`, or `SWAMP_SERVE_URL` on a checkout that is not
  v3, the command runs in serve's namespace. A line on stderr says so, but not
  with `--json`, so check the namespace first when scripting.

## CLI Commands

All commands support `--json` for machine-readable output.

### Assign a Namespace

```bash
swamp datastore namespace set <slug> --json
```

- Validates the slug (lowercase alphanumeric + hyphens, max 64 chars). Rejects a
  datastore layout directory name (`data`, `outputs`, `config`, `logs`, ...) and
  any name in the repo's `datastore.directories`
- Checks for conflicts — rejects if the slug is already registered by a
  different repo (via `.namespace.json` manifest)
- Registers the namespace manifest at `{slug}/.namespace.json`
- Updates `.swamp.yaml` with `datastore.namespace: <slug>`

The slug must be unique per datastore. Two repos cannot claim the same
namespace.

### Migrate Data Layout

```bash
swamp datastore namespace migrate --json           # Preview (dry run)
swamp datastore namespace migrate --confirm --json # Execute
swamp datastore namespace migrate --reverse --json # Preview reverse
swamp datastore namespace migrate --reverse --confirm --json # Execute reverse
```

Moves data between solo layout (`{prefix}/data/...`) and namespaced layout
(`{prefix}/{namespace}/data/...`).

- **Preview mode** (no `--confirm`): scans all subdirectories, reports file
  counts and sizes. No data is moved.
- **Execute mode** (`--confirm`): moves files, invalidates the catalog, and
  marks extension datastores dirty for the next sync.
- **Reverse** (`--reverse`): flattens namespaced paths back to solo layout.
  Refuses if the un-namespaced path already contains data (collision detection).

### List Namespaces

```bash
swamp datastore namespace list --json
# Alias:
swamp datastore namespaces --json
```

Lists all registered namespaces in the datastore by scanning for
`.namespace.json` manifests. Shows which namespace (if any) belongs to the
current repo.

### Remove a Namespace

```bash
swamp datastore namespace unset --json                  # Remove from config only
swamp datastore namespace unset --migrate --json        # Preview reverse migration
swamp datastore namespace unset --migrate --confirm --json  # Execute reverse + remove
```

Clears `datastore.namespace` from `.swamp.yaml`. With `--migrate`, also reverses
the data layout (same as `namespace migrate --reverse`).

## Multi-Repo Workflow

The standard flow when two repos share a remote datastore (e.g. S3 or GCS):

```bash
# Repo 1 (infra):
swamp datastore setup extension @swamp/s3-datastore \
  --namespace infra \
  --config '{"bucket":"shared-bucket","prefix":"swamp","region":"us-east-1"}'

# Repo 2 (platform):
swamp datastore setup extension @swamp/s3-datastore \
  --namespace platform \
  --config '{"bucket":"shared-bucket","prefix":"swamp","region":"us-east-1"}'
```

This assigns the namespace and configures the datastore in one step. After
setup, each repo's data lives under its own namespace prefix. Locks are
per-namespace (`{prefix}/.locks/{namespace}.lock`), so the repos don't contend.

> **Note:** `namespace set` + `namespace migrate` is only needed when converting
> an existing solo repo to a namespaced layout — not for new shared setups.

## Cross-Namespace Data Access

CEL point lookups (`data.latest`, `data.version`) are implicitly scoped to the
current namespace. To read data from another namespace, use foreign catalog
methods:

```bash
# Pull catalog metadata from foreign namespaces
swamp datastore catalog pull --namespaces infra,platform --json
```

This fetches `.catalog-export.json` from each foreign namespace and imports it
into the local catalog. After pulling, `data.query` can reference behaviors from
those namespaces.

Each export speaks only for its own namespace. The pull refuses the repository's
own namespace and any value not shaped like a namespace. It drops export rows
that name another namespace, and rows whose behavior type, id or data name is
not a plain path segment (such as `..` or a name holding `/`). It warns with the
count and reports it as `rejectedRows` in the JSON output. Exports for
namespaces that were not requested are ignored and listed under `ignored`.

Foreign content (the actual data attributes) is fetched on demand when a CEL
expression accesses them — it is not persisted locally.

## Namespace Manifests

Each namespace is tracked by a `.namespace.json` file at
`{namespace}/.namespace.json` in the datastore:

```json
{
  "namespace": "infra",
  "repoId": "uuid-of-the-repo",
  "registeredAt": "2026-06-03T00:00:00.000Z"
}
```

The manifest enables:

- **Conflict detection**: `namespace set` checks if the slug is already claimed
  by a different `repoId`
- **Discovery**: `namespace list` scans for manifests to enumerate all
  namespaces

## Repo Bound to a Reserved Namespace

A repo bound to a layout directory name before the name was reserved still
loads, but `namespace migrate`, `namespace unset --migrate` and re-running
`datastore setup extension` refuse to run, and `swamp doctor datastores` fails
its `reserved_namespace` check. `doctor datastores --repair` skips the
un-migrated data repair and, on an extension datastore, the unpushed cache files
repair, so it refuses a contamination wipe. It runs the rest. Move it to another
name by hand (filesystem datastore, `<ds>` is the datastore path, `<old>` the
reserved name):

1. `swamp datastore namespace set <new>`
2. Move the layout directories inside `<ds>/<old>/` (`data`, `outputs`,
   `definitions-evaluated`, ...) into `<ds>/<new>/`. Leave anything that is not
   a layout directory — it is un-namespaced data that happens to share the
   directory.
3. Delete `<ds>/<old>/.namespace.json`, and `<ds>/<old>/` if it is now empty.
4. If un-namespaced data remains at the datastore root, run
   `swamp datastore namespace migrate --confirm`.
5. `swamp doctor datastores` — every check should pass.

For a bucket-backed datastore (S3, GCS) the same move is a copy of the `<old>/`
key prefix to `<new>/`; that path has not been exercised, so confirm with the
user and back up the bucket first.

## Path Resolution

- **Solo mode** (no namespace): `{datastore}/{subdir}/...`
- **Namespaced mode**: `{datastore}/{namespace}/{subdir}/...`

The local tier (`.swamp/`) is never namespaced — only the remote/external
datastore is partitioned.
