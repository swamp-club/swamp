# Swamp Repository Skill

Manage swamp repositories through the CLI. All commands support `--json` for
machine-readable output.

**Verify CLI syntax:** Always run `swamp help repo` to confirm exact flags
before executing — the output is structured JSON.

## Quick Reference

| Task                           | Command                                                                                                      |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------ |
| Initialize repository          | `swamp repo init [path] --json`                                                                              |
| Upgrade repository             | `swamp repo upgrade [path] --json`                                                                           |
| Remove dropped tools' settings | `swamp repo prune [path] [--dry-run] --json`                                                                 |
| Start web interface            | `swamp repo webapp [path] --json`                                                                            |
| Show datastore status          | `swamp datastore status --json`                                                                              |
| Setup filesystem datastore     | `swamp datastore setup filesystem --path <path> --json`                                                      |
| Setup extension datastore      | `swamp datastore setup extension <type> --config '<json>' --json`                                            |
| Sync remote datastore          | `swamp datastore sync --json`                                                                                |
| Check lock status              | `swamp datastore lock status --json`                                                                         |
| Force-release stuck lock       | `swamp datastore lock release --force --json`                                                                |
| Set namespace                  | `swamp datastore namespace set <slug> --json`                                                                |
| Migrate namespace layout       | `swamp datastore namespace migrate [--confirm] --json`                                                       |
| Migrate v2 datastore to v3     | `swamp datastore migrate-v3 <step>` (early access): see [references/migrate-v3.md](references/migrate-v3.md) |
| List namespaces                | `swamp datastore namespace list --json`                                                                      |
| Remove namespace               | `swamp datastore namespace unset --json`                                                                     |
| Pull foreign catalogs          | `swamp datastore catalog pull --namespaces <list> --json`                                                    |
| Add extension source           | `swamp extension source add <path> [--only models,vaults,...]`                                               |
| Remove extension source        | `swamp extension source rm <path>`                                                                           |
| List extension sources         | `swamp extension source list --json`                                                                         |

## Repository Structure

```
my-swamp-repo/
├── models/                  # Behavior definitions (YAML)
├── workflows/               # Workflow definitions (YAML)
├── vaults/                  # Vault configurations (YAML)
├── extensions/              # Custom extensions (TypeScript)
├── .swamp/                  # Runtime data (datastore, gitignored)
├── .swamp.yaml              # Repository metadata
└── CLAUDE.md                # Agent instructions
```

`swamp repo init` creates this structure. Top-level directories (`models/`,
`workflows/`, `vaults/`) hold source-of-truth YAML committed to git. `.swamp/`
holds runtime data and can be gitignored. Init also creates a `local_encryption`
vault named `default` and sets `defaultVault: default` in `.swamp.yaml`; pass
`--no-vault` to skip it.

For detailed walkthroughs of each operation, see [reference.md](reference.md).
