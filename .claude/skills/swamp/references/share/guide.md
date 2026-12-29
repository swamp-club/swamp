# Swamp Share Skill

Guide a solo swamp user through promoting their repo so a teammate can clone and
collaborate. State machine with gates — do not advance until the current state's
**Verify** passes.

```
assess → datastore (gate) → vaults (gate) → commit → team mode → joiner instructions
```

## CRITICAL Rules

- **Never skip the assess step.** Always show the checklist first — it is the
  anchor for every invocation.
- **Never run commands silently.** Show the user what you are about to run and
  explain why before executing.
- **Resume from partial state.** If the user returns mid-flow, re-run the assess
  step to detect current state and pick up where they left off.
- **Prefer interactive commands over flag assembly.** Use
  `swamp datastore setup` and `swamp vault migrate <vault>` without flags — they
  launch interactive wizards. Only fall back to explicit flags when the user
  provides all config upfront or when re-running a failed command with the same
  arguments.
- **On failure, re-run the exact same command.** When a command fails (e.g.
  credential error), save the full command string. After the user fixes the
  issue, re-run that saved command verbatim — do not re-assemble it from
  conversation context, as that risks typos and drift.
- **Check provider auth before migration.** Before running
  `swamp vault migrate`, verify the target provider's CLI/credentials are
  working (e.g. `op whoami` for 1Password, `aws sts get-caller-identity` for
  AWS). Surface the auth requirement and let the user fix it before attempting
  the migration.
- **Verify CLI syntax**: Always run `swamp help <command>` to confirm exact
  flags before executing — the output is structured JSON.
- **VCS detection**: Check for `.jj` directory to determine if the repo uses
  jujutsu or git. Hand off to the `jujutsu` skill or `github-pr` skill
  accordingly for the commit step.

## Quick Reference

| Task                   | Command                                     |
| ---------------------- | ------------------------------------------- |
| Check datastore status | `swamp datastore status --json`             |
| List vault types       | `swamp vault type search --json`            |
| List vaults            | `swamp vault search --json`                 |
| Set up datastore       | `swamp datastore setup` (interactive)       |
| Migrate a vault        | `swamp vault migrate <vault>` (interactive) |
| Check git remote       | `git remote -v`                             |
| Run diagnostics        | `swamp doctor datastores --json`            |

## State 1: assess

**Gate:** None (first state).

**Action:** Gather current repo state and show a checklist:

```bash
swamp datastore status --json        # current datastore type + health
swamp vault search --json            # all vaults and their types
git remote -v                        # git remote configured?
```

Present as a checklist:

- ✓/✗ Git remote configured
- ✓/✗ Datastore is external (not filesystem at `.swamp/`)
- ✓/✗ Each vault's provider type (green if not `local_encryption`)

**Already shareable:** If datastore is external AND no vaults are
`local_encryption`, say: "This repo is already shareable." A `local_encryption`
vault that holds no secrets and is not `defaultVault` (for example the `default`
vault after the user pointed `defaultVault` at a team vault) does not count.
Offer team mode and joiner instructions (skip to State 5).

**Verify:** Checklist is displayed and the user sees what needs to change.

## State 2: datastore (gate)

**Gate:** State 1 passed, datastore is `filesystem` at the default `.swamp/`
path.

**Skip:** If the datastore is already external, skip to State 3.

**Action:** Ask the user where they want to store data. Once you have the choice
and config details, build a single `swamp datastore setup` command and run it.
Save the exact command string — if it fails, you will re-run it verbatim after
the user fixes the issue.

Before building the command, ask: **"Will other repos share this datastore?"**
If yes, ask for a namespace slug (lowercase alphanumeric + hyphens, e.g.
`infra`) and add `--namespace <slug>` to the `setup extension` command. This
assigns the namespace during setup in one step — no separate `namespace set` +
`namespace migrate` needed.

**v3 or v2.** A new shared datastore on S3 or GCS is v3 (`--format 3`): the team
then writes it through `swamp serve` (State 5, team mode). Check
`swamp datastore status --json` first:

- **The repo has no records:** set up v3. Pull or update the extension first
  (`swamp extension pull <type>`): v3 needs `@swamp/s3-datastore` or
  `@swamp/gcs-datastore` 2026.10.16.5 or later, and the latest is recommended.
  The bucket prefix must be new and empty.
- **The repo already has records:** `--format 3` refuses a repo with records, so
  set up v2 on the bucket, then move it to v3 with `swamp datastore migrate-v3`:
  `rehearse`, `cutover --to prefix=<new prefix>`, then `finish` (`revert` before
  `finish` undoes a cutover). See
  [../repo/references/migrate-v3.md](../repo/references/migrate-v3.md). Stay on
  v2 only when the user asks for it. It needs the extension at 2026.12.08.2 or
  later, and 2026.12.08.4 or later is recommended for namespaced prefixes.
- **The user asks for v2:** use `--format 2` in place of `--format 3`.

| Choice                      | Command                                                                                                                  |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| AWS S3                      | `swamp datastore setup extension @swamp/s3-datastore --format 3 --config '{"bucket":"…","prefix":"…","region":"…"}'`     |
| Google Cloud Storage        | `swamp datastore setup extension @swamp/gcs-datastore --format 3 --config '{"bucket":"…","prefix":"…","projectId":"…"}'` |
| S3-compatible (MinIO, etc.) | Same as S3 but add `"endpoint":"http://…","forcePathStyle":true` to config                                               |
| Shared filesystem           | `swamp datastore setup filesystem --path <path>` (v3 by default, one writer at a time; `--format 2` for v2)              |
| v2 (repo with records)      | The same commands with `--format 2`; add `--namespace <slug>` when other repos share the datastore                       |
| Other                       | `swamp extension search <keyword> --label datastore` → then `swamp datastore setup extension <type> --config '{…}'`      |

`setup extension` carries the repo's control plane (`.swamp/_control`: token
secrets, schedules, waits and the like) to the new datastore, and refuses rather
than leave it behind. See
[references/control-plane.md](references/control-plane.md) for what moves and
each refusal's way out.

**Verify:** `swamp datastore status --json` shows the new type and
`healthy: true`.

**On Failure:** The most common failure is a credential or access error (403,
connection refused). When this happens:

1. Explain what the error means and what the user needs to fix
2. **Save the exact command** you ran
3. Wait for the user to say they've fixed it
4. **Re-run the saved command verbatim** — do not rebuild it from conversation
5. If it fails again, consult
   [references/troubleshooting.md](references/troubleshooting.md)

## State 3: vaults (gate, per vault)

**Gate:** State 2 passed (or skipped).

**Skip:** If no vaults exist, or no vaults use `local_encryption`, skip to
State 4.

**Action:** For each vault on `local_encryption`:

1. Ask which provider to migrate to (AWS Secrets Manager, Azure Key Vault,
   1Password, or search for another)
2. **Pre-flight auth check** — verify the provider's credentials are working
   before attempting the migration:
   - 1Password: `op whoami`
   - AWS Secrets Manager: `aws sts get-caller-identity`
   - Azure Key Vault: `az account show`
   - If the check fails, tell the user what to set up and wait
3. Build the migration command:
   `swamp vault migrate <vault> --to-type <type> --config '{...}' --force` Use
   `--force` to skip the interactive confirmation (you already confirmed with
   the user conversationally).
4. If the user says "same for all", batch the remaining vaults with the same
   type and config.

The user can skip individual vaults ("I'll do that later") — show them as ✗ in
the checklist on the next assess.

**The `default` vault:** `swamp repo init` creates a `local_encryption` vault
named `default` and makes it `defaultVault`, so most repos reach this state with
one. Check `swamp vault list-keys default --json`, then offer two choices:

- **Migrate it** like any other vault, when it holds secrets the team needs. It
  keeps the name `default`, so `vault.get(default, ...)` references and
  `defaultVault` keep working.
- **Point `defaultVault` at the team vault** in `.swamp.yaml`, when the user
  already has a shared vault. Leave `default` in place for per-machine secrets,
  and say that sensitive outputs now go to the team vault.

**Verify:** `swamp vault search --json` shows migrated vaults with the new type.

**On Failure:** Save the exact command. Most failures are auth-related — the
pre-flight check should catch these, but if not, explain the error, wait for the
fix, and re-run the saved command. See
[references/troubleshooting.md](references/troubleshooting.md).

## State 4: commit

**Gate:** State 3 passed (or skipped).

**Action:** Show which files changed and why:

- `.swamp.yaml` — datastore configuration updated
- `vaults/` — vault configs updated with new provider types

Detect VCS type:

- If `.jj/` directory exists → use the `jujutsu` skill
- Otherwise → use the `github-pr` skill (or direct `git` commands)

Offer to create the commit. Do not commit without asking.

**Verify:** Changes are committed (or the user chose to skip).

## State 5: team mode

**Gate:** State 4 passed (or skipped).

**Skip:** If the datastore is v2, skip to State 6.

**Action:** A v3 datastore takes one writer at a time, so a team writes it
through `swamp serve`. Follow [../serve/team-mode.md](../serve/team-mode.md)
"Set up serve" with the user:

1. `swamp datastore config migrate` (team mode needs `managedConfig: true`).
2. Stop serve if it runs, then `swamp datastore claim --address <serve URL>`.
3. Start serve with `--address <serve URL>`. For several serve nodes, give each
   its own `--advertise-address`.

Ask for the serve URL members will use; for Kubernetes, see team-mode.md
"Kubernetes".

**Verify:** `swamp datastore status --json` reports the claim, and serve's
`/ready` answers `200`.

## State 6: joiner instructions

**Gate:** State 5 passed (or skipped).

**Action:** Generate copy-pasteable onboarding instructions tailored to the
actual configuration. See
[references/joiner-instructions.md](references/joiner-instructions.md) for the
template. For a team-mode datastore, a member needs no storage credentials: they
clone, then run `swamp auth server-login --server <serve URL>`; the cloned
`.swamp.yaml` already names `serverAddress`.

**Verify:** Instructions are shown to the user.

## References

- [reference.md](reference.md) — detailed walkthroughs with CLI output shapes
- [references/joiner-instructions.md](references/joiner-instructions.md) —
  joiner instruction template
- [references/troubleshooting.md](references/troubleshooting.md) — common
  failure modes and recovery
- [references/control-plane.md](references/control-plane.md) — what the control
  plane holds, what setup carries, and its refusals
