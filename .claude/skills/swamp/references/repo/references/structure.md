# Repository Structure Reference

## Overview

Swamp stores entities as flat files in top-level directories (`models/`,
`workflows/`, `vaults/`), with internal data (artifacts, outputs, runs) in
`.swamp/`.

## Complete Directory Layout

```
my-swamp-repo/
├── .swamp/                      # Internal data storage (source of truth)
│   ├── definitions/             # Behavior definitions by normalized type
│   │   ├── command/
│   │   │   └── shell/
│   │   │       └── {name}.yaml  # (legacy: {uuid}.yaml also supported)
│   │   └── @user/
│   │       └── my-type/
│   │           └── {name}.yaml
│   │
│   ├── definitions-evaluated/   # Evaluated behavior definitions (expressions resolved)
│   │   └── (same structure as definitions/)
│   │
│   ├── data/                    # Behavior data by normalized type
│   │   └── {normalized-type}/
│   │       └── {model-id}/
│   │           └── {data-name}/
│   │               ├── 1/
│   │               │   ├── raw           # Actual data content
│   │               │   └── metadata.yaml # Version metadata
│   │               ├── 2/
│   │               │   ├── raw
│   │               │   └── metadata.yaml
│   │               └── latest → 2/       # Symlink to latest version
│   │
│   ├── outputs/                 # Method execution outputs
│   │   └── {normalized-type}/
│   │       └── {model-id}/
│   │           └── {output-id}.yaml
│   │
│   ├── workflows/               # Workflow definitions
│   │   └── {workflow-id}.yaml
│   │
│   ├── workflows-evaluated/     # Evaluated workflow definitions
│   │   └── {workflow-id}.yaml
│   │
│   ├── workflow-runs/           # Workflow execution records
│   │   └── {workflow-id}/
│   │       └── {run-id}.yaml
│   │
│   ├── vault/                   # Vault configurations
│   │   └── {vault-type}/
│   │       └── {vault-id}.yaml
│   │
│   ├── secrets/                 # Encrypted secrets (local_encryption only)
│   │   └── local_encryption/
│   │       └── {vault-name}/
│   │           ├── .key         # Encryption key (NEVER commit)
│   │           └── {secret-key} # Encrypted secret data
│
├── models/                      # Behavior definitions by type
│   └── {normalized-type}/
│       └── {name}.yaml          # (legacy: {uuid}.yaml also supported)
│
├── workflows/                   # Workflow definitions (flat files)
│   └── workflow-{name}.yaml     # (legacy: workflow-{uuid}.yaml also supported)
│
├── vaults/                      # Vault configurations by type
│   └── {vault-type}/
│       └── {vault-id}.yaml
│
├── extensions/                  # Custom user extensions
│   ├── models/                  # TypeScript behavior types (behaviors/ also loads)
│   │   ├── my_behavior.ts
│   │   └── aws/
│   │       └── s3_bucket.ts     # Nested organization supported
│   ├── vaults/                  # TypeScript vault implementations
│   └── datastores/              # TypeScript datastore implementations
│
├── .claude/                     # Claude Code configuration
│   ├── skills/                  # Skills from pulled extensions
│   └── settings.local.json      # Claude permissions
│
├── .swamp.yaml                  # Repository metadata
├── .gitignore                   # Git ignore (auto-generated)
└── CLAUDE.md                    # Agent instructions
```

The bundled `swamp` and `swamp-getting-started` skills install to the user-level
skills directory (`~/.claude/skills` for Claude Code), not into the repository.

## Key Files

### .swamp.yaml

Repository marker and metadata:

```yaml
swampVersion: "0.1.0"
initializedAt: "2025-01-15T10:30:00Z"
upgradedAt: "2025-01-20T14:00:00Z"
modelsDir: "extensions/models" # optional, default shown; extensions/behaviors also loads while this is the default
workflowsDir: "extensions/workflows" # optional, default shown
vaultsDir: "extensions/vaults" # optional, default shown
datastoresDir: "extensions/datastores" # optional, default shown
trustedCollectives: # optional, default: ["swamp"]
  - swamp
  - myorg
trustMemberCollectives: false # optional, default: false
extensionInstallPolicy: trusted # optional, default: off
resourceSize: # optional
  warnBytes: 67108864 # default 64 MiB: warn when one resource is larger
  maxBytes: 268435456 # unset by default: refuse a larger resource write
```

`resourceSize` bounds what one `writeResource` call stores. Past `warnBytes` the
write logs a warning naming the behavior, method, resource and size; past
`maxBytes` it is refused before anything is saved. A bad value is warned about
and ignored. Reads are guarded separately: a run that would exhaust memory
loading oversized data fails naming the item and its size.

`trustedCollectives` controls which extension collectives auto-resolve on first
use. Only the first-party `swamp` collective is trusted by default. It limits
explicit `extension pull`/`install`/`update` too only when
`extensionInstallPolicy: trusted` is set: then a package or any dependency from
an untrusted collective is refused before download.

Collectives the user belongs to (cached during `auth login` / `auth whoami`) are
NOT trusted automatically (swamp-club#465) — trust each one explicitly with
`swamp extension trust add <collective>`. Set `trustMemberCollectives: true` to
opt into trusting every membership collective at once. Once a collective is
trusted, its extensions auto-resolve but are pinned to the version recorded in
the committed `upstream_extensions.json` lockfile, so a trusted collective
cannot silently push an updated version — moving versions requires an explicit
`swamp extension pull` / `swamp extension update`. In a managed-config repo on
an S3 or GCS datastore, an auto-installed extension is recorded in this checkout
only; the auto-resolve output names the command that shares it with the team,
`swamp extension pull <name>@<version> --force`.

Manage trusted collectives via the CLI:

```bash
swamp extension trust list                # Show trusted collectives
swamp extension trust add <collective>    # Add a collective; warns if the registry shows none of its extensions
swamp extension trust rm <collective>     # Remove a collective
swamp extension trust auto-trust <on|off> # Toggle membership auto-trust
```

### CLAUDE.md

Agent instructions generated on init. In a repo that already keeps its own rules
in `AGENTS.md`, swamp writes them to `.claude/rules/swamp.md` instead, so Claude
Code keeps reading `AGENTS.md`. Contains:

- Skills list
- Getting started guide
- Command reference

### settings.local.json

Claude Code permissions for swamp commands (excerpt; each pre-approved
`swamp behavior` command is listed next to its legacy `swamp model` twin):

```json
{
  "permissions": {
    "allow": [
      "Bash(swamp model get:*)",
      "Bash(swamp behavior get:*)",
      "Bash(swamp workflow:*)",
      "Bash(swamp vault get:*)",
      "Bash(swamp vault list-keys:*)",
      "Bash(swamp data:*)",
      "Bash(swamp repo:*)"
    ]
  }
}
```

## Data Directory Details

### Behavior Definitions (.swamp/definitions/)

YAML files containing behavior input configuration:

```yaml
id: 550e8400-e29b-41d4-a716-446655440000
name: my-shell
version: 1
tags: {}
methods:
  execute:
    arguments:
      run: "echo 'Hello'"
```

**Path pattern**: `.swamp/definitions/{normalized-type}/{name}.yaml`

- `normalized-type`: e.g., `command/shell`, `@user/my-type`
- `name`: behavior name (e.g. `my-server`); legacy files may use UUID instead

### Behavior Data (.swamp/data/)

Versioned data artifacts produced by methods:

```
.swamp/data/command/shell/{model-id}/result/
  1/
    raw           # JSON: {"stdout":"Hello","exitCode":0}
    metadata.yaml # {"version":1,"createdAt":"...","tags":{"type":"resource"}}
  2/
    raw
    metadata.yaml
  latest → 2/
```

### Workflow Runs (.swamp/workflow-runs/)

Execution records for each workflow run:

```yaml
id: e3f4a5b6-c7d8-4e9f-0a1b-2c3d4e5f6a7b
workflowId: f4a5b6c7-d8e9-4f0a-1b2c-3d4e5f6a7b8c
status: succeeded
startedAt: "2025-01-15T10:30:00Z"
completedAt: "2025-01-15T10:30:05Z"
jobs:
  - name: main
    status: succeeded
    steps:
      - name: step-1
        status: succeeded
        duration: 2000
```

## File Ownership and Permissions

### Files to Never Commit

These files contain sensitive data and are included in `.gitignore`:

| Path                     | Reason                          |
| ------------------------ | ------------------------------- |
| `.swamp/secrets/keyfile` | Encryption key for local vaults |
| `.swamp/secrets/**`      | Encrypted secret data           |
| `.claude/`               | Claude Code local config        |

### Recommended .gitignore

Auto-generated on `swamp repo init` as a managed section:

```gitignore
# BEGIN swamp managed section - DO NOT EDIT

# Runtime data (not needed in version control)
.swamp/

# Local extension sources (developer-specific, not shared)
.swamp-sources.yaml

# END swamp managed section
```
