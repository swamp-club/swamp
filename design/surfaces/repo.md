---
audience: maintainer, operator
last-verified: 2026-09-07 @ 58652907
---

# swamp repo

A swamp repo holds all the behaviors and code for automating tasks with swamp.

Initializing a repo creates the needed directories and copies in the swamp-\*
skills. Upgrading a repo moves the skills, and anything else that needs it, from
one version to the next.

The repo should have a `.swamp.yaml` file at its root recording the swamp
version it was initialized or upgraded with.

Init should write instructions that say the repository is for building
automation with swamp and when to use the linked skills. The agent should try to
use swamp for most tasks.

For Claude Code those instructions go in `CLAUDE.md`, except where a `CLAUDE.md`
would hide the repo's own `AGENTS.md`. Claude Code reads `AGENTS.md` only when
no `CLAUDE.md` exists, so the claude tool picks its target from the repo, taking
the first rule that matches:

1. `.claude/rules/swamp.md` already exists, or `CLAUDE.md` is a symlink (Claude
   Code's documented `CLAUDE.md -> AGENTS.md` setup): write
   `.claude/rules/swamp.md`. Swamp never writes through a symlinked
   `CLAUDE.md`.
2. `CLAUDE.md` already holds swamp's managed section: keep it there. When the
   file holds nothing else and `AGENTS.md` has the repo's own content, add an
   `@AGENTS.md` import inside the managed section.
3. `AGENTS.md` has the repo's own content and there is no `CLAUDE.md`: write
   `.claude/rules/swamp.md`. Claude Code loads rules files alongside
   `AGENTS.md`.
4. Otherwise: write `CLAUDE.md`.

The repo's own content means anything outside swamp's managed section. When
another enrolled tool (codex, opencode, ...) also keeps swamp's section in
`AGENTS.md`, Claude Code reads swamp's instructions twice, once from its own
target and once from `AGENTS.md`. The copies are identical, so this is accepted
rather than deduplicated. Swamp
never writes its Claude instructions into `AGENTS.md` itself, because Claude
Code before 2.1.277 (and some sessions before 2.1.281) reads only `CLAUDE.md`
files and rules, and would lose swamp's rules. A repo whose `.gitignore`
covers `.claude/` keeps the rules file out of version control, so teammates get
it from their own `swamp repo upgrade`, as they already do the skills.

## Multi-tool Repos

A repo can be enrolled for several AI agent tools at once (Amp, Claude Code,
Cursor, OpenCode, Codex, Copilot, Kiro). The marker file stores the enrolled
list as `tools: AiTool[]`. Each tool's scaffolding (skills directory,
instructions file, settings/hooks) is written separately, since the paths do
not conflict.

- `swamp repo init --tool <X> [--tool <Y>...]` sets the enrolled list.
- `swamp repo upgrade --tool <X> [--tool <Y>...]` replaces it.
- Plain `swamp repo upgrade` (no `--tool`) keeps `marker.tools` and re-syncs
  scaffolding for every enrolled tool.
- `swamp repo init --force` on an existing repo replaces the enrolled list
  (`claude` without `--tool`) and rewrites the scaffolding. Every other
  `.swamp.yaml` setting is kept, `datastore` and `repoId` included; only
  `--server` replaces `serverAddress`, and swamp's `.gitignore` section becomes
  managed. It is not a way to reset the datastore: `swamp datastore setup` is.
- `--tool none` clears the list and cannot be combined with other tool values.
- Duplicate `--tool` values are deduped at the CLI.

When the list shrinks, scaffolding for dropped tools is not deleted, to avoid
destructive surprises. The renderer shows a "files were not deleted" note so the
user can clean up by hand. Swamp's own settings for a dropped tool are the
exception, removed only by the deliberate `swamp repo prune`: audit hook entries
that are exactly swamp's command (they would otherwise keep running swamp on
every tool call), files swamp overwrites on every upgrade, and the Kiro default
agent when it is `swamp`. Init and upgrade report what is left as
`prunableSettings` and name it in the note. `ToolSettingsPruner`
(`src/domain/repo/tool_settings_pruner.ts`) never reads or writes a symlinked
file or one whose directory resolves outside the repo; those are `skipped`. A
change it attempts that throws is reported under `failed` instead, and
`repo prune` then exits 1. A marker with no `tools` field
predates enrollment and counts `claude` as enrolled; a plain upgrade leaves the
field absent rather than writing an empty list, which would mean `none`. Older
releases did write that empty list, so on disk it cannot be told from `none`:
when nothing is enrolled and `claude` settings remain, the log-mode note and
the prune output suggest `swamp repo upgrade --tool claude` before pruning.

The **primary tool** is `marker.tools[0]`, or `"claude"` for unenrolled repos
(`resolvePrimaryTool(marker)` in `src/domain/repo/primary_tool.ts`). Commands
that still work on one tool use it: audit recording
(`src/cli/commands/audit.ts`) and extension skills directory resolution
(`extension_list.ts`, `extension_rm.ts`). `swamp doctor audit` reads
`marker.tools[0]` directly with no `"claude"` fallback, and throws
`NoToolConfiguredError` when no tool is enrolled and `--tool` is absent
(`src/cli/commands/doctor_audit.ts`). Since the primary is the first entry,
appending a tool does not change it.

The `.swamp.yaml` marker migrates lazily: `RepoMarkerRepository.read()` turns the
legacy `tool: <single>` shape into `tools: [<single>]` and drops the old field.
The next marker write saves the new shape.

A `.swamp.yaml` that holds no settings (empty, comments only, an empty mapping, a
list or a scalar) is refused by `read()` with `EmptyRepoMarkerError`; only a
missing file reads as null. Read as "no settings", it would put a repo on a
shared datastore back on its local `.swamp`, where another checkout can take the
same versions. Only `swamp repo init --force` accepts such a file, and writes a
new marker over it. A marker that lost some keys but not all is not detected.

`RepoMarkerSchema` (`src/domain/repo/repo_marker_schema.ts`) lists every
`.swamp.yaml` key and every `datastore` key; a test pins it to `RepoMarkerData`
and `DatastoreConfigData`. `read()` warns about a key the schema does not list,
or one in the wrong block, and keeps it, so a rewrite saves it unchanged.
`datastore.config` belongs to the provider and is not checked. Warnings raised
before logging starts wait until it does, then print once per process.
`swamp repo schema get` prints the schema as JSON Schema for editors and CI.

The compiled swamp binary should contain everything needed to initialize a
repository, including the skill files, so the CLI can write them out.

## Superseded Skill Detection

If the binary is upgraded without `swamp repo upgrade`, the repo keeps old skill
directories that the new version has merged. `SUPERSEDED_SKILLS` in
`superseded_skills.ts` lists their names.

On every repo-scoped command, the CLI checks the repo-local skill directories
from `supersededSkillDirs()` for superseded subdirectories and, if any exist,
emits a warning through the deferred-warning system. That list has one directory
per enrolled built-in tool, de-duplicated, and falls back to the primary tool's
directory (`.claude/skills`) when no tools are enrolled:

```
WRN 2 old swamp-managed skill(s) can be safely deleted: swamp-data-query, swamp-extension-model. These have been replaced by the bundled swamp skill. Run 'swamp repo upgrade' to remove them.
```

The check never blocks startup. `swamp repo upgrade` removes the directories
from the global skill directories, from custom tools' skill directories, and,
through `removeSupersededLocalSkills()`, from the same repo-local list the
warning checks. Both go through `resolveSupersededSkillDirs()`, which resolves
each directory's real path. A directory that resolves outside the repository,
such as a committed `.claude` symlink, is neither reported by the warning nor
cleaned by upgrade (upgrade logs that it skipped it). Upgrade deletes through
the resolved path. A skill directory whose path cannot be resolved, or an entry
that fails to delete, is logged without stopping the rest of the cleanup.

## Repository Layout

Source-of-truth files live in top-level directories tracked in git:

- **`models/`**: behavior definitions, `models/{normalized-type}/{name}.yaml`
  (legacy `{uuid}.yaml` also supported).
- **`workflows/`**: workflow definitions, `workflows/workflow-{name}.yaml`
  (legacy `workflow-{uuid}.yaml` also supported).
- **`vaults/`**: vault configurations, `vaults/{vault-type}/{id}.yaml`.
  `swamp repo init` creates the `default` local_encryption vault here unless
  run with `--no-vault` ([vaults](../primitives/vaults.md#the-default-vault)).
- **`grants/`**: declarative access grant files, `grants/{name}.yaml` or
  `grants/{name}.yml`. Each holds a `grants:` array of entries (subject,
  effect, actions, resource, optional condition). They are reconciled against
  stored `source: file:<filename>` grants on `swamp serve` startup and on
  `swamp access reload`. While the server runs, `GrantsDirectoryPoller`
  re-reconciles whenever files in the directory change
  (`src/domain/access/grants_directory_poller.ts`, wired in
  `src/cli/commands/serve.ts`).

Runtime data (versioned behavior data, workflow runs, method outputs, secrets)
goes through a datastore abstraction. The default datastore uses `.swamp/`; it
can also use an external filesystem path or S3. See
[datastores.md](../enablers/datastores.md).

## Configuration

A repo can be configured with an environment file whose attributes control how
swamp operations behave.

### Supported Configuration Options

Vault definitions are not `.swamp.yaml` keys. Each vault has its own
`vaults/{vault-type}/{id}.yaml` file (see Repository Layout). The full marker
key set is `RepoMarkerData` in
`src/infrastructure/persistence/repo_marker_repository.ts`. The user-facing
options are:

- `defaultVault`: the vault used when a method run or `swamp serve` names none.
  `swamp repo init` sets it to `default`, the vault it creates; a `--force`
  reinit keeps the value already recorded.
- `trustedCollectives`: collectives whose extensions auto-resolve on first use.
  Default `["swamp"]`; `[]` disables it. Managed with
  `swamp extension trust list/add/rm`.
- `trustMemberCollectives`: whether to also trust every collective the user
  belongs to (cached from `auth login`/`auth whoami`), on top of
  `trustedCollectives`. Default `false`. Toggled with
  `swamp extension trust auto-trust <on|off>`.
- `extensionInstallPolicy`: `off` (default, also when absent) or `trusted`.
  Under `trusted`, every explicit install refuses a package, or any dependency
  in its tree, from a collective outside the resolved trust list; see Install
  policy in [extensions](../primitives/extensions.md). Not written by
  `swamp repo init`.
- `autoGc`: run garbage collection after method runs. Default `false`. When
  `true`, `collectGarbage` runs for the behavior that just ran, after reports
  finish and the result is shown, using each data item's declared
  `garbageCollection` policy (version-count caps and duration-based retention).
  Errors are logged and never fail the run. GC runs inside the `modelMethodRun`
  stream (`src/libswamp/models/run.ts`) before the CLI releases behavior locks
  and flushes datastore sync, so on a synced datastore the deletions go out in
  the same post-run push. With `autoGc` on, every write — including a workflow
  step's — also prunes versions beyond an integer `garbageCollection` cap; a
  workflow step gets no post-run pass. `swamp data gc` still does repo-wide
  manual GC.
- `garbageCollection`: how long each kind of history is kept, and whether
  swamp enforces it on its own (swamp-club#3473). See
  [Retention](#retention). Separate from `autoGc`, which trims one behavior's
  data versions by their declared policy.
- `resourceSize`: per-resource size limits for `writeResource`. `warnBytes`
  (default 64 MiB) logs a warning naming the resource and its size; `maxBytes`
  (unset by default) refuses the write. A value that is not a positive whole
  number of bytes, or a `maxBytes` below `warnBytes`, is warned about and
  ignored, never refused. See
  [data.md](../primitives/data.md#writing-data).
- `serverAddress`: default `swamp serve` URL for the repo. When set, every
  serve-aware command uses it without `SWAMP_SERVE_URL` or `--server`.
  Precedence: `--server` flag > `--profile` > `SWAMP_SERVE_URL` env >
  `SWAMP_SERVER_URL` env > `SWAMP_PROFILE` > `.swamp.yaml serverAddress` (see
  [Named profiles](../primitives/serve.md#named-profiles)). Set it with `swamp repo init --server <url>` or
  by editing `.swamp.yaml`. `repo init` refuses a URL with a username,
  password, query string or fragment, because `.swamp.yaml` is usually
  committed. The value is never used to authenticate: the token comes from
  `--token`, `SWAMP_SERVER_TOKEN`, `SWAMP_SERVER_TOKEN_FILE` or
  `~/.config/swamp/servers.json`, and none of them sends a token meant for
  another server to it. `SWAMP_SERVER_TOKEN_FILE` applies only to an address
  that `--server`, `SWAMP_SERVE_URL` or `SWAMP_SERVER_URL` names, and
  `SWAMP_SERVER_TOKEN` likewise, except that a set `SWAMP_SERVER_URL` pairs it
  with its own server alone. Keep credentials out of it when editing by hand
  too.

### Run Garbage Collection

`swamp run gc` removes old workflow-run records (`.swamp/workflow-runs/`) and
method outputs (`.swamp/outputs/`). `data gc` does not cover these; it
handles `.swamp/data/` (versioned data with lifetime/version policies).

- **Default retention**: the `garbageCollection` keys `workflowRuns`,
  `outputs` and `evaluatedSnapshots`, each falling back to `retention` (see
  [Retention](#retention)). Omitted values use 30 days
  (`DEFAULT_WORKFLOW_RUN_RETENTION_DAYS` and `DEFAULT_OUTPUT_RETENTION_DAYS`
  in `src/domain/data/run_lifecycle_service.ts`). `--older-than` overrides
  runs and outputs for one invocation; snapshots then follow their runs.
- **Terminal runs only**: only succeeded, failed or cancelled runs are deleted.
  Running and suspended workflow runs are never deleted, however old.
- **Run snapshots**: each collected run's evaluated-workflow snapshot
  (`.swamp/workflows-evaluated/runs/{run-id}/`) goes with it. A snapshot with
  no run record is an orphan and is removed once it is older than both the
  workflow-run retention and one hour (`MIN_ORPHAN_SNAPSHOT_AGE_MS`); the age
  guard exists because the snapshot is written before the run record's first
  save. `swamp workflow delete` removes the snapshots of the runs it deletes,
  after the runs, a batch of runs at a time, and the definition last. Run IDs always come from the `workflow-run-{run-id}.yaml`
  filenames, never from a record's body, and must be a single path segment.
  Orphan detection compares against the run records in the same datastore, so
  `workflow-runs` and `workflows-evaluated` must resolve to the same datastore
  (the default); split across tiers, snapshots of runs recorded elsewhere look
  orphaned once past retention.
- **Run logs**: an output's run log goes with it, found through the output's
  recorded `logFile`. Run logs are always written under the repo-local
  `.swamp/outputs/`, even when outputs are stored in a datastore. A `logFile`
  outside the output's own method directory is left alone: a workflow step's
  output points at its workflow run's log, which workflow-run gc removes.
  `swamp behavior delete` removes an output's run log the same way.
- **Orphaned run logs**: gc also removes run logs in the repo-local
  `.swamp/outputs/` that no remaining output references. These include logs
  left behind by earlier gc runs, and logs from runs that failed before saving
  an output. A direct method run writes its output record only when it
  finishes, so while it runs its log looks orphaned too. A log is swept only
  once it is past the retention cutoff and has not been written for 7 days,
  whatever `--older-than` or the method's `outputLifetime` says. A method
  directory holding a record gc cannot read keeps all its logs.
- **Cost**: deleting a record costs the same however much history is kept
  beside it. The emptied directories above a deleted file are removed with a
  remove that fails on a directory still holding entries
  (`cleanupEmptyParentDirs`), never by listing them, and run listings are read
  in full before anything is deleted, since on macOS a failed remove makes a
  listing still open on that directory skip entries (swamp-club#3535).
  Measured on a filesystem datastore on macOS for swamp-club#3535: 220 old
  runs beside 20,000 kept ones take about 7 seconds; 98,000 runs and 137,000
  outputs take about 150 seconds.
- **Per-workflow retention**: a workflow's own `garbageCollection` replaces
  the run retention for its runs (see
  [Run Retention](../primitives/workflows.md#run-retention)); `--older-than`
  overrides it too.
- **One workflow**: `--workflow <name|id>` collects only that workflow's
  runs, their logs, snapshots and wait records, and leaves outputs,
  auto-definitions and orphaned snapshots alone. A serve without the
  `run-gc-workflow` capability would drop the scope, so `--server` refuses
  to send it there.
- **Flags**: `--dry-run`, `--force`, `--older-than <duration>` (uses
  `parseDuration`; units m, h, d, w, mo, y), `--workflow <name|id>`.
- **Automatic**: with `garbageCollection.automatic: true` the same
  collectors run on their own; see [Retention](#retention).

### Retention

`.swamp.yaml` `garbageCollection` sets how long each kind of history is kept
(swamp-club#3473):

```yaml
garbageCollection:
  retention: 30d          # default for every kind below except data, bookkeeping and autoDefinitions
  automatic: true         # enforce it: serve timer, CLI end of command
  workflowRuns: 14d       # run records, run logs, wait records, claims
  evaluatedSnapshots: 3d  # optional; unset, snapshots go with their runs (orphans swept)
  outputs: 7d             # method outputs and their run logs
  data: 30d               # opt-in only: every data version, the latest included
  audit: 90d              # .swamp/audit logs; default for serve audit stores (with automatic on)
  bookkeeping: 24h        # opt-in: serve worker GC grace, with automatic on (leases, dispatches, workers, enrollment tokens)
  autoDefinitions: 60d    # opt-in only: auto-definitions left with no data and no outputs
  versionLimits: true     # default: serve applies each data name's declared garbageCollection, automatic or not
```

- **Declared version limits** (`versionLimits`, on unless `false`): each data
  name keeps what its spec declares (`garbageCollection`: a count, or a
  duration that never removes the latest version), by the same rules as
  `swamp data gc` (`keep_last_versions.ts`). `swamp serve` applies it hourly
  even without `automatic`: with `automatic` off its pass runs this kind
  alone (`RetentionPolicy.enforcedKinds`). The CLI end-of-command pass runs
  it only with `automatic` on. It is not a duration, so it never makes
  `hasAnyRetention` true, and doctor's retention scan leaves it to the pass.
  A pass that applies only declared limits never compacts v3 history before a
  cutoff (`appliesCutoffs`): that would drop the newest-commits floor, which a
  declared limit does not imply; the maintenance timer folds the removals.
  On v3 it leaves a version that another unit of work in the process
  allocated and has not ended, whose content may still be read for its commit;
  the name counts as busy, so the pass is incomplete and a later one collects
  it (swamp-club#5874).

- **Units**: as `--older-than`: `m` is minutes and `mo` months, so
  `data: 6m` keeps six minutes of data, not six months. Leave a key unset
  to keep that kind forever.
- **Precedence** (`RetentionPolicy`, `src/domain/retention/`): a one-off
  override (`--older-than`), then the kind's key, then `retention`. For
  runs, a workflow's own `garbageCollection` comes before the kind's key; the
  `workflowRuns` watermark then records each such workflow's cutoff
  (`workflowCutoffs`) so its reaped-before hint and doctor's check use it. A kind
  with none of these is never reaped automatically; the manual commands keep
  their built-in defaults.
- **Validation** (`checkRetentionConfig`): as before, `.swamp.yaml` is
  refused only for a `garbageCollection` that is not a mapping, or a
  `workflowRuns`/`outputs` that is not a positive duration. A bad value in a
  key recognised since swamp-club#3473 (`retention`, `automatic`,
  `evaluatedSnapshots`, `data`, `audit`, `bookkeeping`, `autoDefinitions`), and an explicit
  `evaluatedSnapshots` longer than the run retention, is logged once and
  ignored by the policy; a value longer than `1000y` is held at `1000y`.
  The file itself keeps the user's block as written, so a command that
  rewrites `.swamp.yaml` never strips or changes it. Unknown keys are
  logged once and ignored. An unset `evaluatedSnapshots` follows the run
  retention rather than `retention`, so `retention: 30d` with
  `workflowRuns: 7d` is valid; only an explicit value removes a kept run's
  snapshot early, aged from the later of the snapshot and the run's finish.
- **What is never removed**: runs that have not finished (running,
  suspended, waiting, interrupted) and their snapshots; a finished nested
  run whose parent has not finished; data of the built-in access and serve
  state types (`swamp/server-token`, `grant`, `group`, `enrollment-token`,
  `worker`, `step-lease`, `pending-dispatch`, `fleet-probe`, see
  `retention_exemptions.ts`); a data name with a deferred write not yet
  promoted. Definitions, vaults and repo config are configuration, not
  history; only auto-definitions are removed, and only when
  `autoDefinitions` is set.
- **Data**: opt-in and strict. Only an explicit `data` key turns it on; the
  shared `retention` never does, since it deletes latest versions, a
  behavior's current state included. A name whose latest version is older
  than the cutoff is deleted, version by version (so a version a serve run
  writes meanwhile survives and becomes latest), and `data.latest()` for a
  behavior that has not run within the window finds nothing. It applies to
  manual `swamp data gc` too. Candidates come from the catalog's
  `created_at` index, not a scan. Grants and groups are exempt in both their
  stored spellings (`swamp/grant`, `@swamp/grant`).
- **Auto-definitions**: opt-in and strict, like `data`: only an explicit
  `autoDefinitions` key turns it on. Direct type execution leaves one file
  per behavior name in `.swamp/auto-definitions/`, and a workflow that gives
  each run its own name adds one per run. An auto-definition is removed
  (`judgeAutoDefinition`, `src/domain/retention/auto_definition_reaper.ts`)
  only when its type is not exempt, it has no data versions and no method
  outputs, no workflow names it literally (`modelIdOrName` or `modelName`),
  and its file is older than the cutoff. A run rewrites the file only when
  its global arguments change, so the missing data and outputs carry the idle
  signal: an auto-definition that ran within the outputs retention keeps an
  output and stays. The file age only guards one created too recently to have
  written either; a v3 replay or a pull rewrites file times, which can delay a
  removal by up to one cutoff but never bring it forward. The pass takes the
  name's create lock and, on serve, tries the model lock without waiting
  (`tryModelLock`); the CLI pass holds the datastore lock, which keeps runs off
  their model locks. It checks data and outputs again under those locks (a type's outputs are
  listed once per pass and again only when its output directories changed), then
  removes the evaluated definition and the definition. Removing one discards
  global arguments set with `swamp behavior edit`, and the next run by name
  creates a new definition with a new id. A step that names its behavior
  through an expression is not seen by the reference check, and neither is a
  per-worker lane definition (`perWorkerBehaviorName`), which no workflow names
  literally, so only its data and outputs keep it; such a definition is created
  again by name on the next run. A run that looked a definition up
  before retention removed it and locked it after is refused with
  `definition_changed_under_lock` (direct runs, serve runs and workflow steps
  alike) and succeeds when run again. `swamp run gc` applies the key too;
  `--older-than` never does, so a manual gc removes no definition the
  repository did not opt in to. Its confirmation prompt and `--dry-run` name
  each one, and count an auto-definition whose last output the same gc
  removes. `swamp doctor datastores` shows the kind's
  watermark but does not scan for it: what is removable depends on what the
  pass removes first.
- **Version numbers never go back after retention**: before retention
  empties a name it records the name's newest version in a file beside the
  name's directory (`<name>..version-floor`; `..` never occurs in a data
  name), synced like any data file, and the next write continues above it.
  A clone that pulled the old version 1 never sees a different version 1.
  `swamp data delete` and the other delete paths do not raise the floor yet.
  On a v3 datastore the floor is not written: allocation starts above the
  partition's high-water mark, so retention empties a name there too, and
  `swamp data delete` cannot reuse a number either (swamp-club#3532).
- **Automatic passes** (`runRepoRetention`, `src/libswamp/retention/`): the
  collectors run in order (runs, snapshots, outputs, data, declared version
  limits, auto-definitions, audit), in
  batches of 100. Data batches share one scan per pass, resuming where the
  last stopped, so a name retention keeps is read once per pass. Declared
  version limits page the catalog for names above their limit
  (`namesOverDeclaredLimit`, in key order), remove at most a batch of versions
  (a name cut off resumes in the next batch, and serve keeps the scan across
  its passes so a pass cut short resumes where the last stopped), at most
  10,000 versions a pass (`DECLARED_LIMIT_PASS_CAP`, so one pass's commits
  through the leader stay bounded; a large backlog drains over several hourly
  passes) and examine at most a batch of
  names; removals take the `data.gc` path, so on v3 they are ordinary
  commits. Each batch is traced (`swamp.retention.batch`, with
  `retention.names` for declared limits); an outputs batch also exports its listing, scan, orphan-log sweep, commit and gate wait as phases ([serve phase telemetry](../enablers/serve-phase-telemetry.md)).
  - `swamp serve` runs `RetentionGcService` five minutes after start and then
    hourly, for the kinds `enforcedKinds()` names (declared version limits
    alone when `automatic` is off). It reads `.swamp.yaml` each tick, takes the sync gate per batch
    (never for the whole pass), backs off while every run slot is taken,
    shares a mutex with `run.gc` and `data.gc` (taken before the sync gate,
    in that order everywhere), claims the hour only once it holds the
    mutex, runs batches for at most 5 minutes
    (`DEFAULT_RETENTION_GC_BUDGET_MS`), stops at its next batch when a
    `run.gc` or `data.gc` request is waiting on that mutex, and writes one
    `retention.pass` system audit event per pass. Of several serves on one
    datastore, the one that claims the hour (`putIfAbsent` on
    `_control/retention/claims/serve/<hour>`) runs it.
    A first pass over a large backlog fits in one budget: on a filesystem
    datastore (macOS, about 1,000 items a second) a backlog of 98,000 runs,
    98,000 snapshots and 137,000 outputs took one 232-second pass, and serve
    writes, schedules and webhooks kept their normal latency through it. A
    backlog several times that size catches up over as many hourly passes.
    A pass rescans its kind's directories on each batch, which was about 14%
    of that pass (swamp-club#3535).
  - A CLI command that opened the repository to write runs a pass in
    teardown, after its own locks are released (`runRetentionAtCommandEnd`,
    `src/cli/retention_teardown.ts`): at most hourly per checkout
    (`.swamp/retention-last-attempt.json`) and per datastore (an hourly
    claim of its own, `claims/cli/<hour>`: a CLI pass is capped at 10
    seconds, so it never uses up the hour of serve's longer pass), taking the datastore lock through `requireInitializedRepo` with a
    2-second wait (`lockWaitMs`; v2 and custom datastores: on v3 the command
    already holds the writer lease, whose contention is settled when the
    command starts, so the pass runs as that writer), stopping after 10 seconds of batches and
    capping its v3 compaction and chunk sweep at 10 seconds each. A failure
    after the lock was taken releases it at once.
    Read-only commands, hook mode and `swamp serve` itself never run one. A
    failure is logged at debug and never fails the command.
- **Without `automatic`**: serve still applies declared version limits unless
  `versionLimits: false`; the other keys only set the manual commands' defaults
  (`swamp run gc`, `swamp data gc`); audit logs keep their 7 days and serve's
  worker GC its 24-hour grace.
- **Watermarks**: one record per kind at `_control/retention/watermarks/<kind>`
  in the datastore (below the namespace; the extension's control plane on a
  custom datastore), overwritten on each pass: cutoff, retention, last pass,
  counts, and whether the pass finished. A kind a stopped pass never reached
  keeps its previous record. Lookups of a missing run, output or data item
  add "items before `<cutoff>` have been reaped by retention" once that
  kind's last pass finished, reading the record with a 2-second deadline.
- **Proof**: `swamp doctor datastores --retention` scans storage for items
  past their cutoff and fails with the list; with `automatic` on it allows
  two hours past the cutoff (one pass interval and slack). Serve health
  shows each kind's watermark.
- **v3 datastores**: a removal is a new commit, and the removed content stays
  in history until that commit is folded. Each pass compacts history older
  than the 7-day outbox window (`compactRetentionQuietly`) and sweeps chunks
  after their 24-hour grace, so reaped content leaves a v3 datastore within
  about 8 days of being reaped.

## RepoIndexService

The RepoIndexService is a domain event handler for aggregate repository
changes. It is currently a no-op (`NoopRepoIndexService`); the old
symlink-based logical views are gone. Repositories still emit domain events,
which future event-driven features can use.

### Domain Events

Aggregate repositories emit these events when data changes:

**Behavior Events:**

- `ModelCreated` - A new behavior definition was created
- `ModelUpdated` - A behavior definition or data was modified
- `ModelDeleted` - A behavior was deleted

**Definition Events:**

- `DefinitionCreated` - A new definition was created
- `DefinitionUpdated` - A definition was modified
- `DefinitionDeleted` - A definition was deleted

**Workflow Events:**

- `WorkflowCreated` - A new workflow definition was created
- `WorkflowUpdated` - A workflow definition was modified
- `WorkflowDeleted` - A workflow was deleted

**WorkflowRun Events:**

- `WorkflowRunStarted` - A workflow run began execution
- `WorkflowRunCompleted` - A workflow run completed successfully
- `WorkflowRunFailed` - A workflow run failed

**Vault Events:**

- `VaultCreated` - A new vault was created
- `VaultUpdated` - A vault configuration was modified
- `VaultDeleted` - A vault was deleted
- `VaultSecretUpdated` - A secret was stored or updated in a vault
- `VaultSecretDeleted` - A secret was deleted from a vault
- `VaultSecretRead` - A secret was read from a vault
- `VaultSecretAnnotated` - A secret's annotation was updated

### Event Handling

When an aggregate repository emits an event:

1. The repository saves the aggregate (definitions to top-level directories,
   runtime data to the datastore).
2. It emits the matching domain event.
3. The RepoIndexService receives it (currently a no-op).

### Directory Structure

**Behavior definitions (`models/`):**

```
models/{normalized-type}/{name}.yaml
```

Real files, not symlinks, tracked in git. Legacy `{uuid}.yaml` files also work
and are renamed to name-based filenames on save.

**Workflow definitions (`workflows/`):**

```
workflows/workflow-{name}.yaml
```

Real files, not symlinks, tracked in git.

**Runtime data (datastore, default `.swamp/`):**

```
.swamp/data/{normalized-type}/{model-id}/{data-name}/{version}/
.swamp/outputs/{normalized-type}/{method}/{definition-id}-{timestamp}.yaml
.swamp/workflow-runs/{workflow-id}/workflow-run-{run-id}.yaml
```

`swamp run gc` covers the `workflow-runs/` and `outputs/` directories, plus the
per-run snapshots under `workflows-evaluated/runs/` (see
[Run Garbage Collection](#run-garbage-collection) above).

See [datastores.md](../enablers/datastores.md) for how the datastore path is
resolved.
