# Health Checks (Tier 1)

Run `swamp doctor <subcommand>` first when a known integration is suspected of
being unhealthy. Doctor commands are the cheapest, most specific diagnostic —
they exit non-zero on failure, support `--json` for CI, and name the failing
piece in the output.

## Contents

- [When to use Tier 1](#when-to-use-tier-1)
- [`swamp doctor audit`](#swamp-doctor-audit)
- [`swamp doctor extensions`](#swamp-doctor-extensions)
- [`swamp doctor workflows`](#swamp-doctor-workflows)
- [Using doctor in CI](#using-doctor-in-ci)
- [Escalating to other tiers](#escalating-to-other-tiers)

## When to use Tier 1

Reach for a doctor command when the symptom maps to a known integration:

| Symptom                                                                           | Run                                                      |
| --------------------------------------------------------------------------------- | -------------------------------------------------------- |
| Audit log empty after init/upgrade or after AI-tool change                        | `swamp doctor audit`                                     |
| Hooks aren't firing for the configured AI tool                                    | `swamp doctor audit`                                     |
| Extension behavior/vault/datastore/report missing from CLI                        | `swamp doctor extensions`                                |
| `swamp-warning:` line on stderr mentioning a load failure                         | `swamp doctor extensions`                                |
| Pulled extension has missing source files (startup warning)                       | `swamp doctor extensions`                                |
| Pulled extension on disk does not match the lockfile version (startup warning)    | `swamp extension install`                                |
| Datastore extension broken and the datastore cannot be resolved (startup warning) | the `swamp extension pull <name>@<pin> --force` it names |
| Workflow YAML fails to parse or construct                                         | `swamp doctor workflows`                                 |
| `swamp workflow get` errors on a file that search finds                           | `swamp doctor workflows`                                 |
| CI preflight needs to gate on integration health                                  | any, with `--json`                                       |

If the symptom is generic ("command errored", "method failed"), skip Tier 1 and
go to Tier 2 (error inspection).

## `swamp doctor audit`

Verifies that the AI-tool audit integration is wired correctly. Reads the tool
from `.swamp.yaml` unless `--tool` overrides it. Exits 1 on any check fail.

```bash
swamp doctor audit                  # uses tool from .swamp.yaml
swamp doctor audit --tool kiro      # override
swamp doctor audit --json           # machine-readable
```

Supported tools:
`amp | claude | cursor | kiro | opencode | codex | copilot | pi | antigravity | none`.

### Preflight checks

Runs in fixed order. A failure in one check does not abort later checks.

| Check                   | Verifies                                                         |
| ----------------------- | ---------------------------------------------------------------- |
| `binary-on-path`        | The AI tool's binary is reachable on `$PATH`                     |
| `swamp-binary-on-path`  | The `swamp` binary is on `$PATH` (so hooks can call it)          |
| `agent-config-loadable` | The AI tool's config file (e.g. `.claude/...`) parses            |
| `default-agent-set`     | A default agent is configured                                    |
| `recording-smoke-test`  | A synthetic hook payload roundtrips through `swamp audit record` |

Each check returns `pass | fail | skip` with a short message and (on fail) an
actionable hint. `skip` means the check does not apply to the configured tool
(e.g. `tool: none`).

### Output — log mode

```
✓ binary-on-path           Found at /usr/local/bin/claude
✓ swamp-binary-on-path     Found at /opt/homebrew/bin/swamp
✓ agent-config-loadable    .claude/settings.json parsed
✓ default-agent-set        Default agent: swamp-getting-started
✓ recording-smoke-test     audit record accepted the synthetic payload

5 passed, 0 failed, 0 skipped — OVERALL: PASS
```

Fail rows print a `hint:` line beneath them with the remediation step.

### Output — JSON mode

```json
{
  "tool": "claude",
  "overallStatus": "pass",
  "checks": [
    {
      "name": "binary-on-path",
      "status": "pass",
      "message": "Found at /usr/local/bin/claude"
    }
  ]
}
```

Fields per check: `name`, `status` (`pass | fail | skip`), `message`, optional
`hint` (on fail), optional `details` (structured payload for consumers).

A passing check can also carry a `warning`. `overallStatus` is `fail` if any
check fails, `warn` if every check skipped or any carries a warning, `pass`
otherwise. Exit code mirrors `fail` only.

For Claude, `agent-config-loadable` warns when the repo sits below its git root
and neither a user-level hook nor the git root's own settings run the audit
hook: Claude Code reads `.claude/settings.local.json` from the git root, so the
repo's own audit hook does not fire for sessions started there. Fix it with
`swamp audit install --user`, which adds the hook to `~/.claude/settings.json`
(or `settings.json` in `CLAUDE_CONFIG_DIR`). It records calls whose working
directory is inside any swamp repo; it runs on every Bash and PowerShell call in
every project. Remove it with `swamp audit uninstall --user`. A user-level hook
also satisfies the check when the repo file has none. The check also warns when
the repo and user settings run different audit handlers, which records every
call twice; keep one form.

### Common failures

| Hint contains             | Fix                                                                               |
| ------------------------- | --------------------------------------------------------------------------------- |
| "Not found on PATH"       | Install the AI tool, or add its bin dir to `$PATH`                                |
| "swamp not on PATH"       | Install the `swamp` binary into a directory on `$PATH`                            |
| "Could not parse"         | Run the AI tool to regenerate its config; check for hand edits                    |
| "No default agent"        | Set the default agent through the AI tool's UI/config                             |
| "audit record rejected"   | Check `swamp` and AI tool versions match; rerun `swamp repo upgrade`              |
| "below the git root"      | Run `swamp audit install --user`                                                  |
| "records each call twice" | Keep one form of the hook: `swamp repo upgrade` or `swamp audit uninstall --user` |

### `NoToolConfiguredError`

If neither `--tool` nor `.swamp.yaml` declares a tool, the command exits with:

```
No AI tool enrolled in .swamp.yaml (`tools` is empty) and no --tool flag
provided. Pass --tool <name> to audit a specific tool (amp | claude | cursor |
kiro | opencode | codex | copilot | pi | antigravity), or enroll a tool with
`swamp repo upgrade --tool <name>` and try again. Repos initialized with
`--tool none` are not auditable until a tool is enrolled.
```

This is expected first-run UX, not a bug. Either pass `--tool` or enroll a tool
with `swamp repo upgrade --tool <name>`.

## `swamp doctor extensions`

Verifies that every user-defined extension in this repo loads cleanly and that
every lockfile-pinned extension is on disk. Forces a catalog rescan and re-runs
each registry's loader from scratch — cached lazy entries cannot mask failures.
Exits 1 on any registry fail or any pinned extension missing from disk.

```bash
swamp doctor extensions
swamp doctor extensions --json
swamp doctor extensions --verbose
swamp doctor extensions --repair --dry-run
swamp doctor extensions --repair
```

### Flags

| Flag        | Effect                                                            |
| ----------- | ----------------------------------------------------------------- |
| `--json`    | Machine-readable output for CI                                    |
| `--verbose` | Show per-source detail (source path, RowState, fingerprint)       |
| `--repair`  | Prune Tombstoned rows and evict unreferenced bundle files         |
| `--dry-run` | Preview repair operations without executing (use with `--repair`) |

### Registries checked

Four user-facing registries, in fixed order:

| Registry    | Covers                                                  |
| ----------- | ------------------------------------------------------- |
| `model`     | `extensions/models/` and registered behavior extensions |
| `vault`     | `extensions/vaults/`                                    |
| `datastore` | `extensions/datastores/`                                |
| `report`    | `extensions/reports/`                                   |

The `model` row absorbs both `model` and `extension` load warnings — extensions
that augment an existing behavior type fold into the model registry's row.

### Output — log mode

```
✓ model
✓ vault
✗ datastore (1 failure(s))
    • extensions/datastores/my-datastore.ts: Missing version field — must be CalVer (YYYY.MM.DD.MICRO)
✓ report

3 passed, 1 failed — OVERALL: FAIL
```

### Output — JSON mode

All four registry keys are always present, in fixed order, even on a clean run:

```json
{
  "overallStatus": "fail",
  "registries": {
    "model": { "registry": "model", "status": "pass", "failures": [] },
    "vault": { "registry": "vault", "status": "pass", "failures": [] },
    "datastore": {
      "registry": "datastore",
      "status": "fail",
      "failures": [
        {
          "file": "extensions/datastores/my-datastore.ts",
          "error": "Missing version field …"
        }
      ]
    },
    "report": { "registry": "report", "status": "pass", "failures": [] }
  }
}
```

### Common failures

The error string identifies the cause. Most failures fall into these buckets:

| Error fragment                         | Fix                                                                                                                       |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `Missing version field` / `not CalVer` | Add `version: "YYYY.MM.DD.MICRO"` to the extension export                                                                 |
| `type` field not a string literal      | Replace the variable with a literal — the catalog regex requires it                                                       |
| `Import "<dep>" not a dependency`      | Add the dep to the source's `deno.json` `imports` map                                                                     |
| Syntax / unresolvable import           | Fix the file so `~/.swamp/deno/deno check` passes                                                                         |
| `<registry> loader>: …`                | The loader itself threw — read the message; usually a config issue in the source's `deno.json` or a missing native binary |

### Sources running an older build

`keptBundles` (always present in JSON) lists each local source that no longer
bundles while an earlier build of it exists. Swamp keeps running that earlier
build, so runs succeed with the old code. Each entry has `sourcePath`,
`registry` and `error`, and fails that registry. Fix the bundler error in the
source and run doctor again; deleting the bundle does not help.

### Missing pinned extensions

`missingExtensions` (always present in JSON) lists each lockfile entry whose
tracked source files are not on disk: `state` is `absent` (nothing remains) or
`truncated` (some files remain). Either fails the run, while every registry row
still passes:

```
✗ 1 pinned extension(s) missing from disk:
  • @example/missing  absent  .swamp/pulled-extensions/@example/missing
    missing: .swamp/pulled-extensions/@example/missing/manifest.yaml
    → Run 'swamp extension install' to restore it.

5 passed, 0 failed, 1 missing pinned extension(s) — OVERALL: FAIL
```

The fix is in each entry's `remedy`: `install` means run
`swamp extension install`; `deleteAndAutoResolve` means delete the paths in
`removeToReinstall` so the auto-resolver reinstalls it (pulling would pin it in
the team lockfile). Entries with `installsOnNextUse: true` (`remedy: nextUse`)
are advisory: the auto-resolver installs them when a command needs one of their
behavior types. A workflow lookup does not install them, and a managed-config
`swamp serve` restores the team-pinned ones at boot. A fresh clone without a
managed config has every pinned extension absent, so run
`swamp extension install` before `doctor extensions` in CI. Install exits 1
after its report when any pinned extension fails to install.
`swamp extension list` marks the same entries `(absent on disk)`,
`(truncated on disk)` or
`(absent on disk, installed when one of its behavior types is next needed)`.

### Lifecycle findings

`lifecycleFindings` (in JSON only when there are any) lists advisory problems of
lifecycle timers and triggers as `{ kind, type, message }`; they never fail the
run. For what the `signal_*` kinds mean and how a local run differs from
`--server`, see
[lifecycle-timers-triggers.md](../../behavior/lifecycle-timers-triggers.md). A
`SignalTriggerCheckSkipped` entry in `warnings` means the workflows or grants
could not be read, so signal triggers were not fully checked.

For the deeper "extension not in type search" walkthrough (stderr inspection,
source registration, `deno.json` discovery), see
[error-inspection.md](error-inspection.md).

## `swamp doctor workflows`

Checks that every workflow YAML file in the repo can be parsed and constructed
into a valid Workflow domain object. This catches YAML syntax errors and schema
construction failures that `findAll()` silently skips, and YAML files the loader
never reads because of their name. Exits 1 on any load failure. Warnings
(`OVERALL: WARN`) exit 0.

```bash
swamp doctor workflows
swamp doctor workflows --json
```

### What it checks

Checks the same directories and files the workflow loader reads — locally and
over `swamp serve` (`--server`) alike — and for each workflow file:

1. Reads the file content
2. Parses YAML via `@std/yaml`
3. Constructs the domain object via `Workflow.fromData()`

| Directory                                                                 | Files checked                                                                                                                                                                                                                             |
| ------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Primary `workflows/` (the managed config copy when managed config is on)  | Top level only. Every `workflow-*.yaml` must load, so one without `jobs` fails. Any other `*.yaml` / `*.yml` is never loaded: it warns (`⚠`, exit 0), naming its full path, unless it is a `*.yaml` that fails to load, which still fails |
| Extension workflows dir (`extensions/workflows/` or `workflowsDir`)       | `*.yaml` and `*.yml` at any depth                                                                                                                                                                                                         |
| Source-mounted (`.swamp-sources.yaml`) and pulled extension workflow dirs | `*.yaml` and `*.yml` at any depth                                                                                                                                                                                                         |

Extension, source-mounted and pulled directories also hold manifests and data
files an extension ships, so doctor applies the extension loader's rule there:
`manifest.yaml` / `manifest.yml` and any YAML without a top-level `jobs:` key
are not workflows and are skipped. A file there whose `jobs:` key is missing or
misspelled (`job:`) is therefore neither loaded nor reported; only a debug log
line names it. A file reachable through more than one directory is reported
once.

Scope is **load-ability only** — whether the file can be parsed and constructed.
Schema validity (DAG integrity, behavior references, expression validation) is
the job of `swamp workflow validate`.

### Output — log mode

```
Checking workflows...

  ✓ deploy-pipeline
  ✓ nightly-sync
  ✗ emergency-kernel-update
    → YAML parse error at line 42, column 15: bad indentation of a mapping entry

2 passed, 1 failed — OVERALL: FAIL
```

### Output — JSON mode

```json
{
  "overallStatus": "fail",
  "workflows": [
    {
      "file": "/path/to/repo/workflows/workflow-abc.yaml",
      "name": "deploy-pipeline",
      "status": "pass"
    },
    {
      "file": "/path/to/repo/workflows/workflow-broken.yaml",
      "name": "emergency-kernel-update",
      "status": "fail",
      "error": "YAML parse error at line 42, column 15: bad indentation"
    }
  ],
  "totalPassed": 2,
  "totalWarnings": 0,
  "totalFailed": 1
}
```

Fields per workflow: `file`, `name`, `status` (`pass | warn | fail`), `error` on
a failure, `warning` on a warning. `overallStatus` is `fail` if any file failed,
else `warn` if any file warned, else `pass`.

### Common failures

| Error fragment                                                  | Fix                                                                                                                                                                                                                                                                       |
| --------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| YAML parse error at line N                                      | Fix the YAML syntax at the indicated line/column                                                                                                                                                                                                                          |
| `type "shell" is no longer supported`                           | Replace `type: shell` with `type: behavior` using `command/shell`                                                                                                                                                                                                         |
| Invalid uuid / missing name                                     | Add required `id` (UUID) and `name` fields to the workflow YAML                                                                                                                                                                                                           |
| Invalid cron expression                                         | Fix the `trigger.schedule` cron expression                                                                                                                                                                                                                                |
| Extension workflow missing, no error                            | Check its top-level `jobs:` key; rerun with `--log-level debug`                                                                                                                                                                                                           |
| `Not loaded: swamp only reads files named workflow-<name>.yaml` | A warning, or appended to the load error of a broken misnamed `*.yaml`. The message names the file. A workflow: rename it to `workflow-<name>.yaml`, or remove it if it is a stale copy of one that already loads. Not a workflow: move it out of the workflows directory |

### Relationship with `swamp workflow validate`

These two commands are complementary:

- `doctor workflows` catches files that **fail to load** (YAML syntax, missing
  fields, invalid types) and files the loader **skips for their name**, across
  the whole repo. `workflow validate <name>` and `workflow run <name>` report
  only the file that declares the requested name or id: a broken
  `workflow-*.yaml` as its load error, a misnamed file as `Workflow not found`
  followed by the same `Not loaded` sentence, naming the file by its base name.
- `workflow validate` checks **loaded** workflows for semantic validity (DAG
  cycles, undefined behavior references, expression errors).

Run both in CI for complete coverage.

## Using doctor in CI

All doctor commands exit 1 on failure, so they compose directly into CI. Use
`--json` to capture structured output for review.

```bash
# Gate on audit health
swamp doctor audit --json > audit-health.json

# Gate on extension health
swamp doctor extensions --json > extension-health.json

# Gate on workflow health
swamp doctor workflows --json > workflow-health.json
```

Run `doctor extensions` after every PR that touches `extensions/` or
`.swamp-sources.yaml`, after `swamp extension install` on a fresh checkout. Run
`doctor workflows` after every PR that touches workflow YAML files. Run
`doctor audit` after every `init` or `upgrade` step in CI bootstrap.

## Escalating to other tiers

Tier 1 cannot diagnose:

- A method that fails its own preflight checks at run time → see
  [checks.md](checks.md) (different concept: per-method validation, not
  integration health).
- A specific command that errors with a non-doctor failure → go to Tier 2:
  [error-inspection.md](error-inspection.md).
- A workflow that's slow or whose execution flow is unclear → go to Tier 3:
  [tracing.md](tracing.md).
- A "how does X work internally" question, or a Tier-1-clean integration that
  still misbehaves → go to Tier 4: [source-reading.md](source-reading.md).

When `recording-smoke-test` fails with "the swamp-club account check blocks
audit hooks", the hook is not broken: in hook mode the account check never calls
swamp-club, so it passes only on a cached sign-in proof, and without one every
agent hook silently records nothing. `details.hookGate` names the proof state
(`no_credential`, `missing`, `expired`, `invalid`) and `details.configDirOwned`
whether the user owns the config dir. Follow the `hint` (usually
`swamp auth login`, or fixing the config dir's ownership or permissions); do not
edit the hook normalizer.
