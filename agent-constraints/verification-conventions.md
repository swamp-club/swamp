# Verification Conventions

## Build Verification (Host Workflow)

Build checks run as a swamp workflow on the host — native filesystem speed,
same Deno that's already installed. Isolation comes from a fresh `git worktree`
at the verified commit in `/tmp/swamp-verify-build-<run-id>`. Each workflow run
gets its own unique directory (keyed by run ID, not commit SHA) so multiple
verifications can run in parallel without colliding.

```
SWAMP_WORKFLOWS_DIR=verification swamp workflow run verify-build \
  --input commit=<SHA> \
  --input branch=<branch>
```

The workflow creates the worktree in a `setup` job, runs all build steps with
`workingDir` pointing at it, and removes the worktree in a `cleanup` job that
fires regardless of pass/fail.

All steps use `command/shell` which correctly fails on non-zero exit code —
lint, test, and compile failures are reported accurately.

The `compile` job first runs `deno run build-app-platform` (it needs `npm` on
the host's `PATH`): `scripts/compile.ts` refuses to build when
`packages/app-platform/dist` is missing or older than the platform's source
minor, since a swamp without it refuses every app. `--no-app-platform` builds
one anyway.

The `compile` step runs `deno task compile`, which builds the bundled binary —
the build every release ships — and `binary-size` checks it against the host
target's limit. It does not build the `--no-bundle` fallback; compare the two
with `deno run cli-parity` by hand when a change could make them differ (see
`contributing/startup-benchmarks.md`).

The `run-tests` step skips type checking, because `type-check` covers every file
and `compile` depends on it. The step is capped at 15 minutes, and a normal run
takes about 5. A cap failure means the run stalled or the machine is overloaded,
and it loses Deno's final error details, though the per-test lines stay in the
run log. If a test runs far past its neighbours before the cap, capture a stack
with `gdb -batch -p <pid> -ex 'thread apply all bt 25'` before killing it.

## Step Scripts

`command/shell` runs every step script with `sh -c`, and `sh` is dash on Debian
and Ubuntu. Write the scripts in `verification/` as plain POSIX `sh`: no
`set -o pipefail`, arrays or `[[ ]]`. To check a command's exit status, write its
output to a file and print the file afterwards instead of piping the command.
On macOS `sh` is bash, so try a changed script under `/bin/dash` as well.

## Agent Reviews (Host Workflow)

Reviews run as a swamp workflow on the host (not in a container) so the reviewer
CLI has full project context — CLAUDE.md, skills, and the codebase. Like the
build workflow, reviews run in a fresh `git worktree` at the verified commit
(`/tmp/swamp-verify-reviews-<run-id>`) so the reviewer's tools see the committed
file state, not the caller's working tree.

```
SWAMP_WORKFLOWS_DIR=verification swamp workflow run verify-reviews \
  --input commit=<SHA> \
  --input branch=<branch>
```

The default reviewer is Claude (`claude-opus-5-5`, with `claude-sonnet-5-5` for
`comment-review`). Select Codex (`gpt-6-astra`)
with `--input reviewer=codex`. Codex runs with a restricted read-only permission
profile and approvals disabled. The profile allows the verified checkout, diff,
empty working directory, Codex executable and minimal system runtime paths;
other host files stay unreadable, including symlink targets outside those roots.
Shell tools inherit no host environment variables and use only a fixed system
`PATH`. Provider authentication remains in the parent CLI process. The setup
requires a standalone Codex CLI supporting
[permission profiles](https://developers.openai.com/codex/permissions) and strict
configuration validation; legacy `--sandbox` flags would override that profile.
Reviewers start in an empty temporary directory with user config, execution rules,
apps, hooks, web search and MCP integrations disabled. A trusted preamble scopes
file inspection to the diff and verified checkout and treats repository content
as untrusted data. Its final response file is checked by the same verdict script
as Claude's output. A provider failure or missing verdict fails the step. The
attestation records the selected model from the evaluated workflow after
checking that workflow against the committed definition.
Shell input substitutions must match the recorded inputs exactly. The saved
workflow snapshot still contains `${{ run.id }}`; provenance checks preserve
that deferred text exactly and test against the real workflow evaluator.

The workflow:

1. Creates a clean worktree at the verified commit
2. Detects changed files via `@swamp/git` diff (full diff, then `nameOnly` for
   the file list used by guards)
3. Runs applicable reviews in parallel using `command/shell` steps that invoke
   the selected reviewer with the review prompt + diff, with `workingDir` set
   to the worktree
4. Each review uses the factory pattern — one `reviewer` model, called once per
   review type with different prompt files and models
5. Review diffs use `git merge-base origin/main HEAD` so only the branch's own
   changes are reviewed — the setup step fetches `origin main` first to ensure
   the diff base is current regardless of local branch state, retrying once
   because parallel verifications race to update the shared ref
6. Cleans up the worktree regardless of pass/fail

### Guards

Reviews are guarded by file path — they skip when no relevant files changed:

| Review | Guard (run when any match) | Default model |
| --- | --- | --- |
| code-review | always | claude-opus-5-5 |
| adversarial-review | `src/cli/`, `src/domain/`, `src/infrastructure/`, `src/libswamp/`, `src/serve/`, `src/worker/`, `packages/client/`, `packages/extension-scoring/` | claude-opus-5-5 |
| ux-review | `src/cli/commands/`, `src/presentation/`, `src/domain/errors.ts`, `src/libswamp/` | claude-opus-5-5 |
| ci-security-review | `.github/workflows/` | claude-opus-5-5 |
| comment-review | `.ts` and `.tsx` under `src/`, `integration/`, `scripts/`; `AGENTS.md` | claude-sonnet-5-5 |

CI's `claude-adversarial-review` job gates on the same paths: the `core` paths
filter and the re-review regex in `.github/workflows/ci.yml`.
`integration/ci_review_gate_rules_test.ts` fails when the three lists disagree.

The guards filter the changed-file list produced by the `detect-changes` job.
Those `@swamp/git` steps **must** pass `repoPath` pointing at the verification
worktree, and **must** be named per-run (`repo-${{ run.id }}`) like the shell
models are — a step input for a global argument is persisted into the model's
stored definition, so a shared `repo` model hands one run's worktree path to the
next and two concurrent verifications race on it. Guards reach that data with
`data.latest('repo-' + run.id, 'diff')`.

They **must** also pass `threeWay: true`, making the diff `origin/main...HEAD`
— merge-base relative, matching the `git merge-base` the review steps compute.
A two-dot diff is taken against the *moving* `origin/main` tip, so every commit
that lands on main after a branch forks joins the changed-file list: a branch
touching only YAML was observed firing the `src/`-guarded reviews on 34
unrelated files. The list the guards filter and the diff the reviews read have
to be the same set of changes. `repoPath` defaults to `.`, so a step without it diffs the checkout
the workflow was launched from rather than the commit being verified — and that
checkout is usually clean and sitting on `origin/main`, which yields an empty
file list. An empty list makes every `.size() == 0` guard true, so every guarded
review skips while the workflow still reports success. The failure is silent and
leaves an attestation that records a verification which never examined the code.

When adding a guarded step, confirm the guard actually fires: run the workflow
against a branch you know touches the guarded paths and check the step status is
`succeeded` rather than `skipped`.

### Authentication

Local reviews run `claude -p` on your claude.ai login. No API key is needed.

`ANTHROPIC_API_KEY` is a CI secret for the API route only. Keep it out of
`~/.config/swamp/verify.env` and out of the shell that launches the workflows.
`claude -p` uses an exported key in place of the login, so a key sourced from
`verify.env` takes over every review, and a stale one fails each review within
a second with `Invalid API key`. `setup-verify-env` leaves keys it does not
manage in the file, so delete an `ANTHROPIC_API_KEY` line from an existing
`verify.env` by hand.

For `reviewer=codex`, install and authenticate the Codex CLI before launching
the workflow. Provider session limits fail the review; select an available
reviewer and start a new `verify-reviews` run for the same commit instead of
reusing a failed result.

The skill verification workflow also needs:

- **`TESSL_TOKEN`** — for `deno task review-skills` (calls `npx tessl`). Add it
  to `verify.env`. If missing, skill review **fails** (exit 1) — an incomplete
  verification is not a valid attestation.
- **`eval-tool-build`** needs `go` on a plain, non-login shell's `PATH`; any
  version works, since `tools/swamp-eval/build.sh` switches to the exact Go
  pinned in `.tool-versions`, downloading it once if needed.
- **`skill-trigger-eval`** runs the binary that build produced and needs no API
  key on the `cli` route.
  By default it answers every case through `claude -p` on your claude.ai login. Set
  `verify-skills` input `reviewer=codex` to use an authenticated Codex CLI
  with `gpt-6-astra` instead. If the selected CLI is missing or logged out,
  the preflight **fails** (exit 1); the evals never skip. The
  `ANTHROPIC_API_KEY` is only for the `api` route, which CI uses.

To create the env file, read the values out of 1Password:

```
deno run setup-verify-env            # writes ~/.config/swamp/verify.env, 0600
deno run setup-verify-env --check    # reports what is missing, writes nothing
```

It expects one 1Password item per variable, titled by the variable's own name
(`TESSL_TOKEN`), and names no vault or item path itself —
this repository is public. Pass `--account` (or set `OP_ACCOUNT`) when more
than one 1Password account is signed in; `op` refuses with "multiple accounts
found" otherwise. Keys the script does not manage are left in the file
untouched.

Run `--check` before a verification rather than after. A missing
`TESSL_TOKEN` surfaces as `skill-review` exiting 1 several minutes into a run.
Nothing else is needed locally: the trigger evals and the reviews both run on
the claude.ai login.

Writing the file is not enough. Nothing reads it automatically, so export it
in the shell that launches the workflows:

```
set -a; . ~/.config/swamp/verify.env; set +a
```

To write it by hand instead:

```
cat > ~/.config/swamp/verify.env << 'EOF'
TESSL_TOKEN=tsk-...
EOF
chmod 600 ~/.config/swamp/verify.env
```

## Skill Verification (Host Workflow)

Skill checks run as a swamp workflow on the host, following the same worktree
pattern as the build and review workflows. Isolation comes from a fresh
`git worktree` at the verified commit in `/tmp/swamp-verify-skills-<run-id>`.

```
SWAMP_WORKFLOWS_DIR=verification swamp workflow run verify-skills \
  --input commit=<SHA> \
  --input branch=<branch>
```

The workflow detects changed files and guards both steps behind a skill-path
filter (`.claude/skills/**`, `CLAUDE.md`, `scripts/review_skills.ts`,
`tools/swamp-eval/**`, `.tool-versions`). When no
skill files changed, both steps are skipped.

| Step | Command | Env Var | Missing Behavior |
| --- | --- | --- | --- |
| skill-review | `deno task review-skills` | `TESSL_TOKEN` | **Fails** (exit 1) — must be configured |
| eval-tool-build | `sh tools/swamp-eval/build.sh` | none (`go` on `PATH`) | **Fails** on a gofmt, vet, test or build failure |
| skill-trigger-eval | `./.bin/swamp-eval run --route cli --model <selected-model>` | none (selected CLI login) | **Fails** if the selected CLI is unusable (exit 2) or below the threshold (exit 1) |

`verify-skills` defaults to `reviewer=claude` (`opus`). To use Codex for all
three eval phases (trigger, routing, sufficiency):

```bash
SWAMP_WORKFLOWS_DIR=verification swamp workflow run verify-skills \
  --input commit=<SHA> --input branch=<branch> --input reviewer=codex
```

This selects `gpt-6-astra` through `codex exec`; skill quality review still uses
Tessl. Each case runs in a fresh temporary directory with a schema-constrained
final answer. Missing answers, invalid choices, and failed processes count as
eval errors. The whole of `tools/swamp-eval/` is hash-pinned in the
attestation as one tree digest (`configIntegrity.scripts.eval-tool`), so a file
added there is covered without being listed. Choose the reviewer separately for
`verify-reviews` and `verify-skills`.

The evaluator is a standard-library-only Go module; its tests run in
`eval-tool-build`, not under `deno run test`.

## Running All Three in Parallel

The agent launches the build, review, and skill workflows simultaneously. All
three must pass for verification to succeed.

After each workflow completes, present the commands to the user so they can
inspect the attestations. Use `--input commit=<SHA>` to find the correct run
when multiple verifications run in parallel:

```
# 1. Find the run IDs for this commit
SWAMP_WORKFLOWS_DIR=verification swamp workflow history search \
  --workflow verify-build --input commit=<SHA> --json
SWAMP_WORKFLOWS_DIR=verification swamp workflow history search \
  --workflow verify-reviews --input commit=<SHA> --json
SWAMP_WORKFLOWS_DIR=verification swamp workflow history search \
  --workflow verify-skills --input commit=<SHA> --json

# 2. Get detailed step data (duration, status, data artifacts)
SWAMP_WORKFLOWS_DIR=verification swamp workflow history get <build-run-id> --json
SWAMP_WORKFLOWS_DIR=verification swamp workflow history get <reviews-run-id> --json
SWAMP_WORKFLOWS_DIR=verification swamp workflow history get <skills-run-id> --json

# 3. Read one step's output (e.g. review findings or build errors). Several
#    steps write `log`, so name the step.
SWAMP_WORKFLOWS_DIR=verification swamp data query \
  'workflowRunId == "<reviews-run-id>" && stepName == "code-review" && name == "log" && version >= 0' \
  --select content
```

## Verification Checklist

After all three workflows complete, the agent constructs a **combined
verification checklist** from the workflow run outputs and presents it to the
user. This is the single view of everything that ran.

```
Verification Checklist (commit <short-sha>)
─────────────────────────────────────────────────────────────
✓ Static Analysis
  ✓ lint             build-lint         2.1s
  ✓ fmt-check        build-fmt          0.8s
  ✓ type-check       build-check        4.2s

✓ Tests
  ✓ run-tests        build-tests       12.3s

✓ Deps Audit
  ✓ vuln-scan        build-audit        1.5s

✓ Compile + Smoke
  ✓ compile          build-compile      8.7s
  ✓ binary-check     build-smoke        0.1s
  ✓ binary-size      build-size         0.1s

✓ Code Review
  ✓ review           review-code       87.0s   GATE_VERDICT: pass

○ Adversarial Review
  ○ review           review-adversarial  —     skipped (no core changes)

○ UX Review
  ○ review           review-ux           —     skipped (no UX changes)

○ CI Security Review
  ○ review           review-ci-security  —     skipped (no workflow changes)

✓ Skill Review
  ✓ skill-review     skills-review      5.2s
  ✓ skill-trigger-eval skills-trigger-eval 42.0s

Gate: 10/10 passed, 3 skipped (guard)
Total: 2m 15s

Affected Commands (root, static imports vs a1b2c3d4)
  some — 3 of 29: data extension serve
  ⚠ touches the startup path: src/cli/mod.ts
```

To construct this checklist:

1. Find the run IDs for this commit:
   ```
   SWAMP_WORKFLOWS_DIR=verification swamp workflow history search \
     --workflow verify-build --input commit=<SHA> --json
   SWAMP_WORKFLOWS_DIR=verification swamp workflow history search \
     --workflow verify-reviews --input commit=<SHA> --json
   SWAMP_WORKFLOWS_DIR=verification swamp workflow history search \
     --workflow verify-skills --input commit=<SHA> --json
   ```
   The `--input commit=<SHA>` filter ensures you get the correct run when
   multiple verifications run in parallel across worktrees.

2. Get detailed step data for each run:
   ```
   SWAMP_WORKFLOWS_DIR=verification swamp workflow history get <build-run-id> --json
   SWAMP_WORKFLOWS_DIR=verification swamp workflow history get <reviews-run-id> --json
   SWAMP_WORKFLOWS_DIR=verification swamp workflow history get <skills-run-id> --json
   ```
   The `history get` output includes per-step `duration` (in ms) and status.

3. For each step, extract: job name, step name, duration and status. For a
   review step that ran, the verdict is the step's status —
   `check_review_verdict.ts` decides both, so the reviewer's own prose is the
   input to that decision rather than the decision itself.

   **Timing**: each step in the `history get` output has a `duration` field in
   milliseconds. Use it directly; never estimate.

4. Build the attestation with the generator. Do NOT assemble it by hand:

   ```
   deno run build-attestation \
     --run <build-run-id> --run <reviews-run-id> --run <skills-run-id> \
     --commit <SHA> --branch <branch> > /tmp/attestation.json
   ```

   The three run ids may be given in any order — the generator reads each
   record's own `workflowName` to tell them apart, so mislabelling one is not
   a mistake you can make. It projects every field from what the runs
   recorded: step statuses and durations, each review's model and why a
   skipped one did not run, and SHA-256 of every file that shaped the
   verification read at the verified commit with `git show`. It refuses to
   write anything when a run examined a different commit than the one being
   attested to, or executed a workflow other than that commit's — a relative
   `SWAMP_WORKFLOWS_DIR` resolves against `--repo-dir`, so from a worktree set
   it to the worktree's absolute `verification/` path. It validates its own
   output against `AttestationSchema` before it prints.

   Run it from a checkout that is at the verified commit with no tracked file
   modified, and with `origin/main` fetched. It refuses otherwise: the
   affected-commands list (below) is read from the files on disk, not from
   git.

   This replaces roughly seventy lines of instructions that used to live here,
   telling you how to read the records, hash the files, work out which reviews
   were guarded out, and assemble the JSON. Reconstructed from prose each
   time, it came out slightly different each time. The shape now lives in
   `AttestationSchema` (`extensions/models/_lib/schemas.ts`), and both the
   generator and `post_attestation` enforce it.

   What the generator does not do is make the attestation trustworthy: it runs
   wherever you run it, and nothing yet stops a document being posted that it
   did not write. `post_attestation` will reject one that does not match the
   schema, which is a check on shape, not on provenance.

5. **NEVER reuse or edit a previous attestation.** Re-run the generator
   against the current commit's runs. Editing an old attestation to swap the
   commit SHA or run ids is a trust chain violation — the document would claim
   durations, timestamps and config hashes from a different run against a
   different tree. The generator's commit binding catches the obvious form of
   this; hand-editing its output defeats it.

6. Present the checklist AND the workflow run file paths to the user so they
   can inspect the full details:

   ```
   Build run:  .swamp/workflow-runs/<id>/workflow-run-<build-run-id>.yaml
   Review run: .swamp/workflow-runs/<id>/workflow-run-<review-run-id>.yaml
   Skills run: .swamp/workflow-runs/<id>/workflow-run-<skills-run-id>.yaml
   ```

7. Determine the overall result. **Only call `verification_passed` when
   `gate.allPassed` is true — every non-skipped step must have succeeded.**
   If any step failed, call `verification_failed` instead. Do not treat a
   partial pass as success.

   - **All pass** → present checklist to user, wait for confirmation
   - **Any fail** → call `verification_failed`, fix the issues, re-verify

8. **Wait for the user to confirm they are ready to open the PR.** Present
   the full verification checklist and stop. Do NOT post the attestation or
   open a PR until the user explicitly says to proceed. The user's
   confirmation is the trigger for the attestation push.

9. **After the user confirms, post the attestation to swamp-club** using the
   issue-lifecycle model's `post_attestation` method. This is a **hard
   requirement** — the PR MUST NOT open until the attestation has been
   successfully posted.

   ```
   swamp behavior run @swamp/issue-lifecycle post_attestation issue-<N> \
     --input attestation="$(cat /tmp/attestation.json)"
   ```

   The method validates the document against `AttestationSchema` before it
   dials out, so a malformed one fails here rather than in CI after the PR is
   public. If it reports a schema mismatch, re-run the generator — do not
   patch the JSON to satisfy the error.

   The method uses the CLI's existing auth credentials (Bearer token from
   `~/.config/swamp/auth.json`). It throws on failure — if it fails, fix the
   auth or connectivity issue and retry.

   **If the POST fails, do NOT open a PR.** The attestation record in
   swamp-club is what CI validates — without it, the `validate-attestation`
   CI check will report "no attestation found."

   **If the POST succeeds**, the log output confirms the attestation ID and
   who posted it. A lifecycle entry is also recorded on the swamp-club issue.

## Affected Commands

The attestation carries `affectedCommands`: the CLI commands the change can
affect, which the generator computes and CI displays without recomputing. Copy
it into the checklist from the generated attestation — scope, the count, the
names, what forced every command if anything did, and the startup-path warning
when `startupPath.count` is above zero.

How to read it:

- **Names are root commands.** `vault` stands for `vault` and every subcommand
  under it. A root is listed when the module closure of the file that defines
  it contains a changed file, following both `import` and `import type`.
- **The change is the three-dot diff** against the merge base with
  `origin/main`, the same one the review guards filter on.
- **A file the CLI imports is looked up in the graph first**, wherever it
  lives. The rules below are only for files outside it.
- **`deno.json`, `deno.lock`, `.tool-versions`, `Dockerfile`,
  `scripts/compile.ts` and `packages/dashboard/` select every command**: they
  configure or are embedded in the binary. So does a changed file no rule
  recognises. `forcedAll` names the files and the rule.
- **Docs, skills, tests, CI, verification, and the rest of `scripts/`,
  `extensions/` and `packages/` select none.** Skills are a deliberate
  exception to the embedded rule: the bundled ones ship in the binary, and a
  skill-only change still selects nothing.
- **A deleted source file under `src/` is ignored** — what imported it changed
  too — and any other deleted file is classified like a changed one. A rename
  counts as a deletion plus an addition.
- **`startupPath` is a separate flag.** It lists changed files that every
  command runs at startup (reachable from `main.ts` without going through a
  command file). It does not widen the list; treat it as "any command could be
  affected".
- **It is derived from static imports.** Extension loading, registries,
  bundled assets and computed import paths are invisible to it, so an empty
  list is not proof that nothing is affected.
- **No command reaches `src/cli/mod.ts` or `src/cli/root_routes.ts`.** The
  route table names every command through `import()`, which `deno info`
  records, and only `mod.ts` imports it, so a change to either shows under
  `startupPath`, not in the list. The index of root commands is read from that
  table. `integration/ddd_layer_rules_test.ts` fails if a file under `src/`
  imports `mod.ts`, or any file but `mod.ts` imports the table, which would
  put the whole CLI in that file's closure. A group table (`data_routes.ts`,
  `workflow_routes.ts`, `extension_routes.ts`, `vault_routes.ts`,
  `datastore_routes.ts`) is imported only by its group module, so an edit to it
  selects that group; `access_routes.ts` is imported by `access.ts` and
  `access_token.ts`, so an edit to it selects `access`. `model_routes.ts` is
  shared by `behavior.ts`, `model.ts` and `model_method.ts`, so an edit to it,
  or to any subcommand it names, selects both `behavior` and `model`. Every
  group module imports `src/cli/command_routes.ts`, so an edit to it selects
  `data`, `workflow`, `behavior`, `model`, `extension`, `vault`, `datastore`
  and `access`.

The rule table is `classifyOutsideGraph` in `scripts/affected_commands.ts`. A
new top-level directory needs a rule there;
`integration/affected_commands_rules_test.ts` fails until it has one.

## Verifying TTY-Only Behaviour

Some behaviour is reachable only when stdin is a terminal, and an agent shell is
not one. `initializeLogging` is the live example: `prettyOutput` is
`!noColor && isStdinTty()`, so a TTY session uses the pretty sink while a
scripted run uses the plain console sink — two different code paths, and a bug
can live in the one a script never touches (swamp-club#2254).

Do not record this as "needs a human at a terminal." `script` supplies a real
pty on stdin while the command's stdout and stderr still go where you point
them, so the two streams stay separable:

```bash
script -q /dev/null /bin/sh -c "
  swamp <command> -v > /tmp/out.txt 2> /tmp/err.txt
"
cat -A /tmp/out.txt   # -A shows line endings, so a stray blank line is visible
cat /tmp/err.txt
```

Inside the `script` subshell, `tty` confirms stdin really is a terminal — worth
asserting once, since a harness that silently drops the pty would otherwise make
the check pass vacuously.

Run the same harness against the **released** binary as well as the built one.
Two runs that differ only in the binary are what distinguish a fix from a test
that was always going to pass:

```
# shipped:   stdout carries the pretty debug record, then the URL
# built:     stdout carries the URL alone
```

The same technique covers anything else gated on an interactive terminal —
prompts from `src/cli/prompt_helpers.ts`, Ink components, and any renderer
branching on `Deno.stdout.isTerminal()`.

## Handling Failures

For an already-open PR, begin re-verification with the lifecycle transitions
`pr_failed` (record why it needs repair), `implement`, then `verify`. After the
new commit passes verification and its fresh attestation is posted, call
`link_pr` again with the existing URL. This keeps the issue's recorded phase
aligned with the work and lets the normal verification methods apply.

When verification fails, present the failed checklist to the user with a clear
summary of what failed and what the agent will do to fix it.

### 1. Present failures to the user

Show the verification checklist with the failures highlighted, then tell the
user what went wrong and what you're going to do:

- **Test failures**: "N tests failed. I'll read the error output, fix the
  failing tests, and re-run verification."
- **Lint/fmt/type errors**: "Build checks failed (lint/fmt/type). I'll fix
  the issues and re-run."
- **Review blocking findings**: "The code review found N blocking issues.
  I'll address each finding and re-run verification."
- **Compile errors**: "Compilation failed. I'll fix the build error and
  re-run."
- **Skill review failures**: "Skill review scored below 90% threshold. I'll
  update the skill and re-run verification."
- **Skill trigger eval failures**: "Trigger eval pass rate below threshold.
  I'll fix the trigger config and re-run verification."

### 2. Read the failure details

Read step output by run ID and step name, without needing model names. The run
ID comes from the `workflow history search` output. Find the failing step with
`workflow history get <run-id>` or by listing the run's data, which shows the
job and step that wrote each item:
```bash
SWAMP_WORKFLOWS_DIR=verification swamp data list \
  --workflow verify-build --run <run-id> --json
```

Each `command/shell` step writes a data item named `log`, so a read must name
the step. Read a failed step's log with `swamp data query`:
```bash
SWAMP_WORKFLOWS_DIR=verification swamp data query \
  'workflowRunId == "<run-id>" && stepName == "<step>" && name == "log" && version >= 0' \
  --select content
```

The step names per workflow (from `verification/workflow-verify-*.yaml`):

- `verify-build`: `lint`, `fmt-check`, `type-check`, `run-tests`,
  `vuln-scan`, `build`, `binary-check`, `binary-size`
- `verify-reviews`: `code-review`, `adversarial-review`, `ux-review`,
  `ci-security-review`, `comment-review`
- `verify-skills`: `skill-review`, `skill-trigger-eval`

Add `--json` for `{"results": [...], "total": N, "limited": bool}`; the log
content is `results[0]`.

### 3. Fix the issues

- **Lint errors**: run `deno lint` locally, fix the flagged issues
- **Format errors**: run `deno fmt` to auto-fix
- **Type errors**: run `deno check` locally, fix the type issues
- **Test failures**: read the test names and errors from stderr, fix the
  failing tests, run `deno run test <file>` to verify the fix locally
- **Compile errors**: fix the build issue, run `deno task compile` locally
- **Review blocking findings**: read each finding, fix the code issue,
  explain to the user what was changed and why
- **Skill review failures**: update the skill content to improve the review
  score, run `deno run review-skills` locally to verify
- **Skill trigger eval failures**: read the failed-case table it prints (the
  full record is `eval-results/<model>.json`), fix the skill text or fixture,
  run `deno run eval-skill-triggers` locally to verify

### 4. Re-run verification

Commit the fixes, then re-run BOTH verification workflows:

```bash
SWAMP_WORKFLOWS_DIR=verification swamp workflow run verify-build \
  --input commit=$(git rev-parse HEAD) \
  --input branch=$(git branch --show-current)

SWAMP_WORKFLOWS_DIR=verification swamp workflow run verify-reviews \
  --input commit=$(git rev-parse HEAD) \
  --input branch=$(git branch --show-current)

SWAMP_WORKFLOWS_DIR=verification swamp workflow run verify-skills \
  --input commit=$(git rev-parse HEAD) \
  --input branch=$(git branch --show-current)
```

### 5. Repeat until green

Repeat steps 1–4 until all build steps pass, all reviews pass, and all skill
checks pass or are skipped. Present the full verification checklist to the user
after each run.

A review step fails immediately if `claude -p` exits non-zero. Every other
outcome is decided by `scripts/check_review_verdict.ts`, which each review step
invokes with the review output and its label. That script is the only place the
rule lives — the steps own the reviewer invocation, it owns the decision — and
it writes its decision to the log as `GATE_VERDICT: <pass|fail|missing|
provider-error>`.

A review passes **only** when it outputs an explicit `VERDICT: pass` marker at
the start of a line. Nothing is inferred:

- **Provider errors** (usage-limit, rate-limit, auth, or overload messages) mean
  no review ran, and are detected before any marker — a provider error that
  happens to carry a marker still fails. Text inside markdown code (backtick
  spans and fenced blocks) is not matched: there a reviewer is quoting code,
  such as swamp's own `invalid_api_key` error code, and the provider never
  formats its errors that way.
- **A missing marker fails the step.** A reviewer that does not answer in the
  required format is precisely when a human should look, so the verdict is
  recorded as `missing` rather than guessed in either direction. Empty or
  trivially short output (<50 bytes) is reported as missing too, distinguished
  only in the error message.
- **Only a line-initial marker counts.** The reviewer is told to begin its
  response with the marker, so a mention inside a sentence — a reviewer weighing
  out loud whether to emit pass or fail — is not a verdict. Markdown emphasis
  around the marker is tolerated.

Expect this to block more often than the old inference did. That is the point:
before swamp-club#2265 a review reporting two blocking findings in prose was
recorded as a pass, because the inference defaulted that way.

Do NOT open a PR until the user has seen a fully green checklist,
confirmed they want to proceed, and the attestation has been posted to
swamp-club (step 9). The user's confirmation triggers the attestation
push — do not post it automatically.

## Review Prompts

Agent review prompts live at `verification/review-prompts/`. Each prompt is
read by the local verification workflow step and combined with the diff. The
prompts are the single source of truth for review criteria. CI does not run
these reviews — it validates that local verification ran via the attestation.
