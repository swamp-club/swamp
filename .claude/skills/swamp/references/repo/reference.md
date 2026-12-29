## Repository Structure

```
my-swamp-repo/
├── models/                  # Behavior definitions (YAML)
├── workflows/               # Workflow definitions (YAML)
├── vaults/                  # Vault configurations (YAML)
├── extensions/              # Custom extensions
│   ├── models/              # TypeScript behavior types (behaviors/ also loads)
│   ├── vaults/              # TypeScript vault implementations
│   └── datastores/          # TypeScript datastore implementations
├── .swamp/                  # Runtime data (datastore)
│   ├── data/                # Versioned behavior data
│   ├── outputs/             # Method execution outputs
│   ├── workflow-runs/       # Workflow execution records
│   └── ...                  # Other runtime artifacts
├── .swamp.yaml              # Repository metadata
└── CLAUDE.md                # Agent instructions
```

**Top-level directories** (`models/`, `workflows/`, `vaults/`): Source-of-truth
YAML files. These are committed to git and reviewed in PRs.

**`.swamp/` directory**: Runtime data only. Can be gitignored entirely. When an
external datastore is configured, this data lives elsewhere (see Datastores
section below).

## Initialize a Repository

Create a new swamp repository with all required directories and configuration.

```bash
swamp repo init --json
swamp repo init ./my-automation --json
```

### The default vault

Init creates a `local_encryption` vault named `default`
(`vaults/local_encryption/<id>.yaml`, config `auto_generate: true`) and sets
`defaultVault: default` in `.swamp.yaml`, so secrets and sensitive outputs work
without creating a vault first. The `--json` output reports it as
`"vault": { "name": "default", "type": "local_encryption", "created": true }`.

```bash
# Skip the default vault ("vault": null)
swamp repo init --no-vault --json
```

`--force` keeps an existing vault named `default` (`"created": false`) and the
`defaultVault` already in `.swamp.yaml`. `swamp repo upgrade` never adds the
vault, or `defaultVault`, to an existing repo. The vault's key and secrets stay
on the machine (`.swamp/secrets/`), so a clone starts with an empty `default`
vault.

Without `defaultVault`, sensitive outputs go to the first vault by type, then
id; `swamp doctor vaults` warns when a repo has several vaults and no
`defaultVault`.

### Multi-tool repos

`--tool` is repeatable to enroll multiple AI agent tools (Claude Code, Kiro,
Cursor, OpenCode, Codex, Copilot) in the same repo. Each tool's scaffolding
(skills directory, instructions file, settings/hooks) is written independently
since the paths don't overlap. The marker stores the full enrolled list as
`tools: [...]`.

```bash
# Enroll one tool (default: claude)
swamp repo init --json

# Enroll multiple tools at once
swamp repo init --tool claude --tool kiro --json

# Skip tool scaffolding
swamp repo init --tool none --json
```

The **primary tool** is the first entry in `marker.tools` — it's used by
commands that still operate on a single tool (audit recording, extension skills
directory resolution). Order is preserved; appending a tool keeps the existing
primary stable.

Duplicate `--tool` values are silently collapsed. `--tool none` cannot be
combined with other `--tool` values.

### Instructions mode

Each tool's instructions file uses one of two modes that control how
`repo upgrade` handles the file:

- **`shared`** — swamp manages a marked section
  (`<!-- BEGIN swamp managed
  section -->` / `<!-- END ... -->`) inside the
  file, preserving any user content outside the markers. Used by all built-in
  tools (Claude, Cursor, Kiro, OpenCode, Codex, Copilot).
- **`owned`** — swamp fully controls the file and overwrites it on every
  `repo upgrade`. No user content is preserved. Used when you explicitly want
  swamp to own the entire file.

For custom tools defined via `swamp agent setup`, the wizard asks which mode to
use. The default is derived from the filename: root-level files matching a known
set (`AGENTS.md`, `AGENT.md`, `CLAUDE.md`, `CONVENTIONS.md`) default to
`shared`; all other paths default to `owned`.

To override the mode after setup, edit `.swamp-custom-tools.yaml` directly:

```yaml
tools:
  - name: mytool
    instructionsFile: .mytool/rules/swamp.md
    instructionsMode: shared # or "owned"
    skillsDir: .mytool/skills
    skillReferenceStyle: path
```

Use `swamp agent list` to see the current mode for each custom tool.

**Output shape:**

```json
{
  "path": "/home/user/my-automation",
  "version": "0.1.0",
  "created": [".swamp/", "extensions/models/", ".swamp.yaml", "CLAUDE.md"]
}
```

**What gets created:**

- `.swamp/` directory structure for internal storage
- `extensions/models/` directory for custom behavior types (swamp also loads
  `extensions/behaviors/` if you create it)
- `.swamp.yaml` configuration file with version metadata
- `CLAUDE.md` with agent instructions and skill references (with
  `--tool claude`; in a repo that already keeps its own rules in `AGENTS.md`,
  swamp writes `.claude/rules/swamp.md` instead, so Claude Code still reads
  `AGENTS.md`)
- `.gitignore` entries for `.swamp/` and `.swamp-sources.yaml`

### Verify the audit integration

Run `swamp doctor audit` after `init --tool <name>` and after upgrading the
external AI tool. Exits 1 on any check fail — safe to gate in CI. For the full
diagnostic flow (preflight checks, output shapes, common failures, escalation to
other tiers), see
[troubleshooting health checks](../troubleshooting/references/health-checks.md).

Claude Code reads project hooks only from the folder a session starts in (the
git root, for `.claude/settings.local.json`). For a swamp repo nested below its
git root, or sessions started above the repo, run `swamp audit install --user`
to add the audit hook to `~/.claude/settings.json`; it records calls whose
working directory is inside any swamp repo. `swamp audit uninstall --user`
removes it.

## Upgrade a Repository

Update an existing repository to the latest swamp version. This updates skills,
configuration files, and migrates data if necessary.

```bash
swamp repo upgrade --json
swamp repo upgrade ./my-automation --json
```

**Output shape** (abridged):

```json
{
  "path": "/home/user/my-automation",
  "previousVersion": "0.0.9",
  "newVersion": "0.1.0",
  "skillsUpdated": ["swamp", "swamp-getting-started"],
  "instructionsUpdated": true
}
```

Run `swamp repo upgrade` after updating the swamp binary to ensure your
repository has the latest skill files and configuration.

`--tool` on `swamp repo upgrade` has **replace semantics** — the value(s) you
pass become the full enrolled tool list. Plain `swamp repo upgrade` with no
`--tool` flag preserves `marker.tools` and just bumps the version, re-syncing
scaffolding for every enrolled tool.

```bash
# Just bump the version, preserve the enrolled tools
swamp repo upgrade

# Add kiro to a [claude] repo (must list the full intended set)
swamp repo upgrade --tool claude --tool kiro

# Drop kiro from a [claude, kiro] repo
swamp repo upgrade --tool claude

# Clear all enrolled tools (drops scaffolding files stay on disk)
swamp repo upgrade --tool none
```

Dropping a tool from the list does **not** delete its on-disk files (`.kiro/`,
etc.) — remove them by hand if desired. When swamp's own settings for the
dropped tool remain (audit hooks that still run swamp on every tool call,
swamp's plugin files, the Kiro `swamp` agent), the upgrade names those files in
`prunableSettings` and suggests `swamp repo prune`, which removes them:

```bash
swamp repo prune --dry-run --json  # list what would be removed
swamp repo prune --yes             # remove without a prompt (--json never prompts)
```

When `enrolledTools` is empty and `claude` is listed, the repo may only have
picked up `tools: []` from an older upgrade and still use claude: ask before
pruning, and if it does, run `swamp repo upgrade --tool claude` instead.

Prune touches only built-in tools that are not enrolled, and only entries and
files swamp owns: user hooks, `permissions.allow`, skills and instructions files
stay, a file is deleted only when nothing else is left in it, and symlinked or
out-of-repo files are skipped and listed under `skipped`. A file prune tried to
change but could not (a permission error, for example) is listed under `failed`,
and the command exits 1. Adding a tool that didn't share a skills directory with
the previous primary surfaces an `extensionsToReinstall` warning naming pulled
extensions that need to be re-installed for the new tool.

Legacy extension layouts are automatically migrated during upgrade. See
[references/troubleshooting.md](references/troubleshooting.md) for details on
legacy layout migration.

## Check `.swamp.yaml`

swamp warns once per command about a `.swamp.yaml` key it does not read, and
keeps the key as written. When a known key sits in the wrong block, the warning
says where it belongs:

```
.swamp.yaml: ignoring "datastore.serverAddress": it belongs at the top level of .swamp.yaml, not under datastore
```

An unknown key under the `datastore` block of an extension datastore is pointed
at `datastore.config`, where the provider's own settings (bucket, prefix,
region) go.

`swamp repo schema get` prints the JSON Schema for `.swamp.yaml` (the same
output with or without `--json`). The schema refuses unknown keys at the top
level and in `datastore`, and leaves `datastore.config` open:

```bash
swamp repo schema get > swamp-yaml.schema.json
```

- Editors: add a first line to `.swamp.yaml` that reads
  `# yaml-language-server: $schema=./swamp-yaml.schema.json`.
- CI: validate `.swamp.yaml` against the saved schema with any JSON Schema
  validator, such as
  `check-jsonschema --schemafile swamp-yaml.schema.json .swamp.yaml`.

Regenerate the schema after `swamp update`; it describes the installed version.

## Start Web Interface

Launch a local web server for browsing and managing the repository.

```bash
swamp repo webapp --json
swamp repo webapp ./my-automation --json
```

**Output shape:**

```json
{
  "url": "http://localhost:8080",
  "path": "/home/user/my-automation"
}
```

## Datastores

Runtime data (behavior data, workflow runs, outputs, audit logs) is stored in a
configurable **datastore**. `swamp repo init` starts a new repository on a
format 3 (v3) datastore whose commit log is `.swamp/commits` (recorded in
`.swamp.yaml` as `path: .swamp/commits`, `format: 3`); a clone or new worktree
creates its own copy there on first use. `swamp repo init --format 2` (and
`--server <url>`) keeps the format 2 layout in `.swamp/`. An existing repository
keeps its datastore: init `--force` and `repo upgrade` never change it.

### Checking Status

```bash
swamp datastore status --json
```

**Output shape:**

```json
{
  "type": "filesystem",
  "path": "/home/user/my-repo/.swamp",
  "healthy": true,
  "message": "OK",
  "latencyMs": 1,
  "directories": ["data", "outputs", "workflow-runs", "..."]
}
```

On a format 2 datastore, `swamp doctor datastores --repair --json` (add `-y` to
apply) prints one object with a key per repair stage: `unmigrated`,
`v2IndexDamage`, `unreadableVersions`, `catalog`, `duplicateLatest`, `unpushed`
and `contamination`. `v2IndexDamage` drops listed versions that cannot be read
and moves each `latest` marker out of step to the newest readable version, as
`migrate-v3` needs; on a bucket it judges both from the remote index. A version
the bucket lost but this cache still holds is never dropped: it is listed under
`cachedOnly`, to restore; when there is nothing to repair but such versions, the
stage records `v2_index_damage_restore_needed` instead of a preview. With `-y`
it refuses while a serve heartbeat is fresh, the cache holds unpushed writes, or
a migration is in progress. An extension that cannot list its remote index
records `v2_index_damage_skipped`. `unreadableVersions` lists per record the
versions to remove, with `salvageVersions` under `--salvage` or, without it,
`unsalvagedVersions`: versions whose raw content is deleted with them. Each key
holds that stage's `status` object, or `null` when the stage did not run (no
namespace, or the datastore has no contamination repair). A `warnings` array
appears when something about the run itself went wrong, such as a datastore lock
it could not release.

### Setting Up a Filesystem Datastore

Move runtime data to an external directory (e.g. shared NFS mount):

```bash
swamp datastore setup filesystem --path /mnt/shared/swamp-data --json
```

Migrates existing `.swamp/` runtime data to the new path and updates
`.swamp.yaml`. Use `--skip-migration` to skip the data copy.

### Replica Snapshot Interval

A v3 datastore on a bucket replicates through Litestream, which takes a full
snapshot of `commits.db` every `snapshotInterval` (default `1h`, a whole number
of minutes or hours from `5m` to `24h`). A restore, as when a serve node takes
over, reads the last snapshot plus everything after it, so a longer interval
makes restores slower; each snapshot uploads the whole database, so a shorter
one uploads more:

```yaml
datastore:
  type: "@swamp/gcs-datastore"
  snapshotInterval: 30m
```

In team mode a follower restores before it takes over from a stopped leader, so
the interval bounds failover time. On a small team datastore (tens of MB),
`snapshotInterval: 10m` measured a takeover of 51-58 s, against over 100 s at
the default `1h`. It does not help a large one: each restore also checks and
installs the whole database (about a minute at 585 MB), and each snapshot
uploads about half the database, 144 times a day at `10m` (about 42 GB a day at
585 MB). Use `10m` only for a small team datastore that must fail over within a
minute.

### Durable Writes

By default a v2 data write is atomic (it survives a process crash) but is not
synced to disk, so a power cut can lose it or publish an empty version. To sync
every write before it is published, set `durable: true` in the datastore block,
or `SWAMP_DATASTORE_DURABLE=1` when the block does not set it. This costs
several fsyncs per write, roughly doubling write time on a local SSD and more on
macOS or network disks, so enable it where data must survive a power cut:

```yaml
datastore:
  type: filesystem
  path: .swamp
  durable: true
```

With it on, a write whose sync fails exits with
`Could not sync <path> to disk: <reason>`. A version whose own files could not
be synced is not published; when only the final sync of its `latest` marker
fails, the version is already latest and the marker may not survive a power cut.
Treat `EIO` or `ENOSPC` as a disk problem, not a reason to turn syncing off.

On macOS, the default datastore (`.swamp/data`, no custom `path`, no
`namespace`) orders these writes with the `F_BARRIERFSYNC` barrier instead of a
full drive-cache flush, so durable writes there cost a few milliseconds, not
tens. Content still reaches disk before the version is published, but the newest
versions may not survive a power cut. Custom-path, namespaced, extension and v3
datastores, and `data delete`/`rename`/`prune`/`gc`, keep the full flush; set a
custom `path` where the newest versions must survive a power cut.

### Setting Up a v3 Filesystem Datastore

Format 3 is the default: every change is committed to a commit log
(`commits.db`) and each checkout keeps its records in its own `.swamp/`.

```bash
swamp datastore setup filesystem --path /mnt/shared/swamp-v3 --json
```

- With no `--format`, setup uses v3 when the path is new or empty and the repo
  holds no data. A repo with data is set up as format 2, its data is moved, and
  a `format_2_default` warning says to run `swamp datastore migrate-v3`; a path
  that is already a format 2 datastore is joined as format 2. `--format 3` or
  `--format 2` is used exactly as given (`--format 3` refuses a repo with data).
- A repo still on the empty v3 datastore `repo init` made can move to another
  datastore; one with v3 data cannot.
- Teammates join by pulling the committed `.swamp.yaml`. A checkout whose
  `.swamp/` already holds records is refused at its first v3 command with
  `v3_checkout_holds_records`, and nothing is changed. Run
  `swamp doctor datastores --repair` to preview, then add `-y`. This moves the
  records into `.swamp/pre-v3-records/<stamp>/`, and the next command catches up
  from the datastore. The moved records are not in the v3 datastore. With
  `--json` the repair prints one object whose `status` is one of:
  `pre_v3_records_preview` (with `swampDir`, `recordDirs` and
  `preV3RecordsDir`), `pre_v3_records_moved` (adds `destination`), or
  `pre_v3_records_not_needed`. The same applies on S3 and GCS.
- For v3 on S3 or GCS, see "Setting Up a v3 Datastore on S3 or GCS" below.
- One writing process at a time. A write command fails while another process
  (e.g. `swamp serve`) writes the datastore; run it through serve instead.
- `swamp datastore gc --json` deletes content chunks no commit names; on a v2
  datastore it reports there is nothing to collect.
- `swamp datastore status --json` shows `format: 3` and the commit log;
  `commitLog.headCursor` is the last cursor issued. It never decreases on a
  filesystem datastore; on a bucket or extension one, a restore from the replica
  can bring it back to the published head.
- `swamp datastore log [--since <cursor>] [--limit <n>] --json` lists commits
  (cursor, time, principal, kind, subject, keys) from the storage `.swamp.yaml`
  names: run it where that storage is, as on serve's machine. With `--since`,
  oldest first and paged by `nextCursor`; without it, the newest, with
  `olderCursor` when older commits are stored. Control plane changes are not
  commits and do not appear. `--server <url>` (with `--token`) lists a served
  datastore's commits through serve instead, as an admin; only the flag does
  that, never `SWAMP_SERVE_URL` or `serverAddress`.
- A refusal with `datastore_claimed` means `swamp datastore claim` made serve
  the datastore's owner: write through serve by setting `serverAddress` (or
  `SWAMP_SERVE_URL`) to the address the error names and running
  `swamp auth server-login --server <url>`. Reads still work. An admin claims
  with `swamp datastore claim --address <url>` (through the running serve with
  `--server`, or in serve's checkout with serve stopped) and removes the claim
  with `swamp datastore release`. Serve must run with `--address <url>` to write
  a datastore claimed for that address.
- A run cancelled by Ctrl+C or SIGTERM commits its `cancelled` record and the
  outputs it wrote. After a hard kill, a crash or a second Ctrl+C, the next
  command in that checkout removes the run's uncommitted files and logs a
  warning. Only a file holding content the datastore refused to store again is
  moved aside instead of removed; `swamp doctor datastores` lists such copies
  and how to store or discard them.
- After a crash or power loss, a record whose content chunk is missing or
  damaged fails reads with `datastore_v3_record_unreadable` (it does not read as
  absent) while other records keep working. `swamp doctor datastores --json`
  lists such records, checkout files moved aside and short chunks (check
  `v3_content`) with the way out for each. If the checkout's content cannot be
  inspected at all (e.g. a read-only `.swamp/` state directory), `v3_content`
  fails and the command exits 1.
- A refusal with `datastore_v3_replica_root_mismatch` names two replica roots:
  this checkout's datastore names another bucket or prefix than the checkout
  that wrote the newest lineage (the S3 endpoint spelling need not match). Fix
  the checkout's datastore config; nothing was changed. A failing
  `v3_kept_lineages` check, or `swamp datastore gc` refusing because lineages
  are kept, means older swamps forked the datastore across endpoint spellings:
  the listed lineages may hold commits the current state lacks, and chunk
  collection waits until an operator recovers and removes them by hand.
- A refusal with `datastore_format_mismatch` or
  `datastore_format_marker_invalid` saying a crash may have lost the format
  marker: run `swamp doctor datastores --repair` (preview), then add `-y` to
  restore it. A `setup --format 3` that stopped part-way is simply re-run. The
  repair's `--json` output is one object whose `status` is
  `format_marker_preview` (no `-y`; also `datastorePath`, `markerPath`, and
  `marker`: `absent` or `blank`), `format_marker_restored` (same fields), or
  `format_marker_not_needed` (`datastorePath` only). A failed restore exits 1
  with its own error code, or `format_marker_repair_failed`.

### Setting Up a v3 Datastore on S3 or GCS

`datastore setup extension` creates a v3 datastore on a bucket by default. Each
checkout keeps its own copy of the commit log, which Litestream replicates to
the bucket; one machine writes at a time.

```bash
swamp extension pull @swamp/s3-datastore   # the latest release first
swamp datastore setup extension @swamp/s3-datastore \
  --config '{"bucket":"my-bucket","prefix":"swamp","region":"us-east-1"}' --json
```

- Needs `@swamp/s3-datastore` or `@swamp/gcs-datastore` 2026.10.16.5 or later,
  both installed and pinned in the lockfile. With no `--format`, an older or
  unpinned one sets up format 2 with a `format_2_default` warning naming
  `swamp extension update <type>`; `--format 3` refuses it.
- v3 needs a new, empty bucket prefix (no v2 data, namespaces, chunks or
  control-plane records) and a repo with no data. With no `--format`, a prefix
  in use or a repo with data is set up as format 2 (with the migrate-v3 warning
  for data); `--format 2` always sets up format 2.
- Another extension that hosts v3 without a bucket replica target (swamp ships
  the replica through its storage) takes the same default. If it reports v2 data
  (`holdsV2Data`), setup uses format 2.
- On such an extension, swamp checks the replica in the extension's storage (all
  chunks present every 15 minutes, a full download and restore daily) only in a
  process that stays open, such as `swamp serve`. A CLI command stops the checks
  when it exits, so with CLI use alone they rarely finish, and damage there
  shows up when a clone or restore fails. The writer's own copy still holds
  every commit. Datastores with a bucket replica target (S3, GCS) are not
  affected.
- Not on Windows yet, and not through `--server` (which sets up format 2).
- Another machine joins by cloning the repo with its `.swamp.yaml`: its first
  command restores the commit log from the bucket.
- `swamp datastore sync` is refused: v3 replicates as it commits.

### Setting Up an Extension Datastore (e.g., S3)

Store runtime data in S3 for team collaboration using the `@swamp/s3-datastore`
extension:

```bash
swamp datastore setup extension @swamp/s3-datastore \
  --config '{"bucket":"my-bucket","prefix":"my-project","region":"us-east-1"}' --json
```

Verifies the backend, migrates local data to the remote, hydrates the local
cache, and updates `.swamp.yaml`. Subsequent commands automatically sync. See
[references/troubleshooting.md](references/troubleshooting.md) for
`--skip-migration` and edge cases.

### Migrating Between Datastores

1. Check current status: `swamp datastore status --json`
2. Run setup with new backend: `swamp datastore setup <type> ... --json`
3. Verify health: `swamp datastore status --json` — confirm `healthy: true`
4. If unhealthy: check error message, fix credentials/paths, re-run setup

### Manual S3 Sync

```bash
swamp datastore sync --json         # Bidirectional sync
swamp datastore sync --pull --json  # Pull-only
swamp datastore sync --push --json  # Push-only
```

The `filesPulled` and `filesPushed` counts in the output reflect work the sync
command itself performed — they do not double-count any implicit pre-command
sync from other commands, and they are not a no-op summary.

### Lock Management

Datastores use a distributed lock to prevent concurrent write access. Locks
auto-expire after 30 seconds if a process crashes.

```bash
swamp datastore lock status --json           # Show lock holder
swamp datastore lock release --force --json  # Force-release stuck lock
```

After releasing a stuck lock, verify it cleared:

```bash
swamp datastore lock status --json  # Should return null
```

See [references/troubleshooting.md](references/troubleshooting.md) for lock
internals and which commands acquire vs skip the lock.

### Environment Variable Override

For CI/CD, override the datastore without modifying `.swamp.yaml`:

```bash
export SWAMP_DATASTORE=s3:my-bucket/my-prefix
export SWAMP_DATASTORE=filesystem:/tmp/swamp-data
export SWAMP_DATASTORE='@myorg/my-store:{"key":"val"}'
```

For custom datastore implementations, see the
[datastore extension API](../extension/references/datastore/api.md).

### Config Value Interpolation

String values in the datastore `config` object support `${{ }}` expression
interpolation, using the same delimiter syntax as behavior and workflow
definitions. Expressions are resolved during config resolution, before schema
validation and provider creation.

**Environment variables** — `${{ env.VAR_NAME }}`:

```yaml
datastore:
  type: "@myorg/gitlab-datastore"
  config:
    token: "${{ env.GITLAB_TOKEN }}"
    endpoint: "https://${{ env.GITLAB_HOST }}/api/v4"
```

Resolves to the value of the named environment variable. Throws a startup error
if the variable is not set or empty.

**Vault secrets** — `${{ vault.get(vaultName, secretKey) }}`:

```yaml
datastore:
  type: "@myorg/postgres-datastore"
  config:
    connectionString: "${{ vault.get(infra, pg-connection-string) }}"
```

Resolves to the decrypted value of the named secret. All installed vault types
work (native `local_encryption` and extension providers like `@swamp/aws-sm`).

**Limitations:**

- Only `env.*` and `vault.get()` are supported — the full CEL evaluation context
  (behavior references, data lookups) is not available at this bootstrap phase.
- Vault expressions are not supported when `managedConfig: true` — managed
  config stores vault configurations in the datastore tier, creating a circular
  dependency. Use environment variable expressions instead.

**In setup** — `swamp datastore setup extension --config` accepts the same
expressions. Setup resolves them to validate, verify and migrate, and writes the
unresolved expressions to `.swamp.yaml`, so pass a secret as
`${{ vault.get(...) }}` or `${{ env.VAR }}` rather than as a literal. An unset
variable or unknown vault fails setup before anything changes. Setup through
serve (`--server`) refuses a config holding expressions; run it locally on the
repo's host instead.

### Namespaces (Multi-Repo Datastores)

When multiple repos share a remote datastore, each must own a **namespace** to
avoid index collisions. Without namespaces, two repos writing to the same prefix
clobber each other's `.datastore-index.json`.

```bash
swamp datastore namespace set <slug> --json            # Assign namespace
swamp datastore namespace migrate --confirm --json     # Move data to namespaced layout
swamp datastore namespace list --json                  # List all namespaces
swamp datastore namespace unset --json                 # Remove namespace
swamp datastore catalog pull --namespaces <list> --json # Pull foreign catalogs
```

Standard multi-repo flow (new shared setups):

```bash
swamp datastore setup extension @swamp/s3-datastore \
  --namespace infra \
  --config '{"bucket":"shared-bucket","prefix":"swamp","region":"us-east-1"}'
```

For the full command reference, output shapes, and cross-namespace data access,
see [references/namespaces.md](references/namespaces.md).

## Extension Sources

Load extensions from external filesystem paths without copying files. Use this
when testing extensions from a separate development repo, using private
extensions that can't be published to swamp.club, or composing extensions from
multiple locations.

### `.swamp-sources.yaml`

A gitignored file at the repo root. Each entry is a **source** — a path (or
glob) pointing at a directory that contains extensions. Always added to
`.gitignore` by `swamp repo init` and `swamp repo upgrade`.

```yaml
sources:
  - path: ~/code/systeminit/swamp-extensions/model/aws/*
  - path: ~/code/acme-corp/internal-extensions/model/*
  - path: ~/code/my-experimental-vault
    only: [vaults]
```

**Fields:**

- `path` — filesystem path that contains extensions. Supports `~`, `$VAR`, and
  glob patterns (`*`, `**`). Two layouts are accepted:
  1. **Repo root**: a directory with `extensions/<kind>/` subdirectories. Most
     common — matches how published extensions are structured.
  2. **Direct content**: a directory whose files declare extension exports
     (`export const behavior = …`, `export const vault = …`, etc.) or workflow
     YAML. Useful when you want to point at a single-kind development tree or at
     an `extensions/<kind>/` directory directly. When both layouts exist in the
     same directory, the repo-root layout wins — the direct-content files at the
     root are ignored to prevent double-loading.
- `only` — optional filter limiting which extension types to load from this
  source: `models`, `vaults`, `datastores`, `reports`, `webhooks`, `auditSinks`,
  `eventSources`, `workflows`.

### Managing Sources

```bash
# Add a source (creates .swamp-sources.yaml if needed)
swamp extension source add ~/code/swamp-extensions/model/aws/ec2

# Add with glob (all AWS extensions)
swamp extension source add "~/code/swamp-extensions/model/aws/*"

# Add a directory that contains extension files directly (no extensions/ tree)
swamp extension source add ~/code/my-extensions/vault

# Add with type filter
swamp extension source add ~/code/my-vaults --only vaults

# List sources with status
swamp extension source list

# Remove a source
swamp extension source rm "~/code/swamp-extensions/model/aws/*"
```

`swamp extension source add` fails with a clear error if the path contributes no
extensions or apps, so misconfigured paths are caught at add time rather than
silently ignored. After adding, verify the source loaded:

```bash
swamp extension source list --json  # Confirm the new source appears
```

### Load Order

1. **Local extensions** (`extensions/models/`, `extensions/behaviors/`, etc.)
2. **Source extensions** (from `.swamp-sources.yaml`, in order listed)
3. **Pulled extensions** (`.swamp/pulled-extensions/`)

Load order is unchanged. Sources override pulled extensions of the same type.
This means you can pull `@swamp/aws/ec2` from the registry, then add a source
pointing at your local development copy — your local version loads instead.

## Related Guides

| Need                               | Guide                                          |
| ---------------------------------- | ---------------------------------------------- |
| Create/run behaviors               | [behavior](../behavior/guide.md)               |
| Create/run workflows               | [workflow](../workflow/guide.md)               |
| Manage secrets                     | [vault](../vault/guide.md)                     |
| Manage behavior data               | [data](../data/guide.md)                       |
| Create custom TypeScript behaviors | [extension](../extension/guide.md)             |
| Create custom datastores           | [extension](../extension/guide.md)             |
| Understand swamp internals         | [troubleshooting](../troubleshooting/guide.md) |

## References

- **CI/CD integration**: See
  [references/ci-integration.md](references/ci-integration.md) for installing
  swamp in CI, GitHub Actions examples, and version pinning
- **Structure**: See [references/structure.md](references/structure.md) for
  complete directory layout reference
- **Namespaces**: See [references/namespaces.md](references/namespaces.md) for
  multi-repo shared datastores, namespace commands, and cross-namespace data
  access
- **Troubleshooting**: See
  [references/troubleshooting.md](references/troubleshooting.md) for config
  problems and recovery procedures
- **Repository design**: See `design/surfaces/repo.md` in the swamp source repo
- **Behavior structure**: See `design/primitives/behaviors.md` in the swamp
  source repo
- **Datastore design**: See `design/enablers/datastores.md` in the swamp source
  repo
