# Issue Lifecycle

New issues run on the **issue factory**: this repository's own steps
(`issue_factory_process.ts` and `issue_factory_methods.ts`) on three published
extensions of the swamp factory kit, `@swamp/factory/item`, `plan` and
`findings`. Their versions are pinned in `upstream_extensions.json`, and
`swamp extension install` brings a checkout to them. The `issue-lifecycle` skill
runs that by itself.

- **Commands:** `swamp behavior run @swamp/factory/item swamp_<step> issue-42`,
  with the steps and inputs of the table below. `swamp_start` needs no input.
- **Records:** the phase is `state` in `_lifecycle`. The others are named
  `swampPlan`, `swampPullRequest` and so on. What the plan and the reviews are
  judged by is kept in `issue-42-plan` and `issue-42-findings`.
- **Changing it:** `ISSUE_FACTORY.md` says how the factory fits together, where
  each kind of change goes, and how to take a new version of the kit.

An issue that began on the model below is finished there. Everything that
follows describes that model, `@swamp/issue-lifecycle`. The phases, rules and
Lab entries are the same on both.

## The Older Model

The `@swamp/issue-lifecycle` extension model drives interactive issue triage and
implementation planning against swamp-club lab issues. Every plan revision,
feedback round, and adversarial finding is stored as versioned, immutable data,
and every state transition is mirrored to swamp-club as a structured lifecycle
entry.

## Why

Plans are revised in seconds. State is persisted in swamp's data store so you
can walk away and resume later. swamp-club is the single source of truth for the
issue itself — the model fetches the issue by number, classifies it, plans it,
and reports progress back to swamp-club on every transition.

## State Machine

```
created ──[start]──> triaging
triaging ──[triage]──> classified
classified ──[plan]──> plan_generated
plan_generated ──[iterate]──> plan_generated  (feedback loop)
plan_generated ──[approve]──> approved
approved ──[iterate]──> plan_generated  (reopen an approved plan)
approved ──[implement]──> implementing
implementing ──[verify]──> verifying
verifying ──[verification_failed]──> implementing  (fix, or change code)
verifying ──[verification_passed]──> verifying
verifying ──[code_conformance_review, justify_deviations]──> verifying
verifying ──[link_pr]──> pr_open  (after post_attestation, which keeps verifying)
verifying ──[complete]──> notify
pr_failed ──[implement]──> implementing  (any code change)
pr_failed ──[link_pr]──> pr_open  (same verified commit, new PR)
pr_open ──[watch_pr]──> done  (merged: pr_merged, notify, summarize)
pr_open ──[watch_pr]──> pr_failed  (conflict, failed check, changes requested)
```

Pre-flight checks enforce valid transitions. You cannot approve without a plan.
You cannot approve with unresolved critical/high adversarial findings. You
cannot implement without approval. The code conformance review runs after
`verification_passed` and covers the verified commit; `post_attestation`,
`link_pr` and `complete` refuse until that commit has a fully justified review.

An approved plan that turns out to be wrong goes back to planning with
`iterate`. The plan, its version history and its feedback rounds are kept. The
swamp-club issue stays `in_progress`, because swamp-club never moves an issue
backwards. Only the reopen entry itself is recorded under `in_progress`; the
planning entries that follow it (`adversarial_review`, `resolve_findings`,
further `iterate` calls) still target `triaged`, so the issue page groups them
with the earlier planning entries. An issue linked while the plan is reopened is
caught up to `triaged`, and `approve` brings it to `in_progress`. The revised
plan needs a fresh `adversarial_review` before it can be approved again.

## Using with Claude Code (recommended)

Tell Claude:

```
triage swamp-club issue #42
```

The `issue-lifecycle` skill takes over. Claude creates the model instance,
fetches the issue from swamp-club, reads the codebase, classifies the issue,
generates a plan, and shows it to you.

From there, it's a conversation: revise the plan, run adversarial review,
iterate until you approve, then implement and complete.

## Using via CLI (manual mode)

If you want to drive the model directly without Claude:

### Setup

```bash
# Create an instance for swamp-club issue #42
swamp model create @swamp/issue-lifecycle issue-42 \
  --global-arg issueNumber=42 --json
```

### Triage

```bash
# Fetch issue context from swamp-club
swamp model method run issue-42 start --json

# Classify the issue (updates the swamp-club type)
swamp model method run issue-42 triage \
  --input type=bug \
  --input confidence=high \
  --input isRegression=true \
  --input reasoning="Parser fails on nested brackets — regression from #38" --json

# Generate a plan
swamp model method run issue-42 plan \
  --input summary="Fix bracket parsing in tokenizer" \
  --input dddAnalysis="Touches the Parser entity..." \
  --input testingStrategy="Unit tests for tokenizer edge cases" \
  --input-file /tmp/plan.yaml --json
```

### Plan iteration

```bash
# Review the current plan
swamp model method run issue-42 review --json

# Review a specific version
swamp model method run issue-42 review --input version=1 --json

# Submit feedback and a revised plan
swamp model method run issue-42 iterate \
  --input feedback="Step ordering is wrong" \
  --input summary="..." \
  --input dddAnalysis="..." \
  --input testingStrategy="..." \
  --input-file /tmp/plan.yaml --json

# Record adversarial findings (required before approve)
swamp model method run issue-42 adversarial_review \
  --input-file /tmp/findings.yaml --json

# Mark findings resolved after revising the plan
swamp model method run issue-42 resolve_findings \
  --input-file /tmp/resolutions.yaml --json

# Approve when all critical/high findings are resolved
swamp model method run issue-42 approve --json
```

### Implementation

```bash
# Signal implementation has started
swamp model method run issue-42 implement --json

# Mark done once the PR is merged
swamp model method run issue-42 complete --json
```

### Inspection

```bash
# See current state
swamp model get issue-42 --json

# See all stored data (plans, feedback, adversarial findings)
swamp model output search issue-42 --json
```

## Methods

| Method                    | Description                                     | State Transition                          |
| ------------------------- | ----------------------------------------------- | ----------------------------------------- |
| `start`                   | Fetch issue from swamp-club, auto-assign to you | \* -> triaging                            |
| `triage`                  | Classify as bug/feature/security                | triaging -> classified                    |
| `plan`                    | Generate implementation plan                    | classified -> plan_generated              |
| `review`                  | Display current plan (read-only)                | no change                                 |
| `iterate`                 | Revise plan with feedback, or reopen approval   | plan_generated/approved -> plan_generated |
| `adversarial_review`      | Record adversarial review findings for the plan | no change                                 |
| `resolve_findings`        | Mark adversarial findings as resolved           | no change                                 |
| `approve`                 | Lock the plan and transition to in_progress     | plan_generated -> approved                |
| `implement`               | Signal implementation started                   | approved/pr_failed -> implementing        |
| `verify`                  | Start verifying a commit                        | implementing -> verifying                 |
| `verification_passed`     | Record a passing verification of that commit    | no change                                 |
| `verification_failed`     | Record a failure and go back to fix it          | verifying -> implementing                 |
| `code_conformance_review` | Review the verified commit against the plan     | no change                                 |
| `justify_deviations`      | Justify deviations from the plan                | no change                                 |
| `post_attestation`        | Post the attestation for the reviewed commit    | no change                                 |
| `link_pr`                 | Record the PR                                   | verifying/pr_failed -> pr_open            |
| `watch_pr`                | Watch the PR and drive the lifecycle on         | pr_open -> done / pr_failed / no change   |
| `pr_merged`               | Record the merge, which ships the issue         | pr_open -> notify                         |
| `complete`                | Mark lifecycle done                             | verifying/pr_open/releasing -> notify     |
| `link_issue`              | Carry another issue with this lifecycle         | no change                                 |
| `unlink_issue`            | Stop carrying a linked issue                    | no change                                 |
| `mark_duplicate`          | Ship as a duplicate of a shipped issue          | triaging/classified -> notify             |

## Data stored

All data is versioned and immutable. Each `iterate` creates a new plan version
and a new feedback version. You can review any prior version.

| Resource            | What it stores                                |
| ------------------- | --------------------------------------------- |
| `state`             | Current phase and swamp-club issue number     |
| `context`           | Issue title, body, type, status, comments     |
| `classification`    | bug/feature/security + reasoning + regression |
| `plan`              | Implementation plan (versioned per iteration) |
| `feedback`          | Human feedback (versioned per round)          |
| `adversarialReview` | Adversarial review findings for current plan  |
| `linkedIssues`      | Issues carried with this one (`link_issue`)   |
| `duplicate`         | Canonical issue and PR (`mark_duplicate`)     |
| `prWatch`           | Outcome of the latest `watch_pr` run          |

## Swamp Club Integration

The issue-lifecycle model operates directly on swamp-club lab issues. There is
no GitHub integration — create the issue in swamp-club first, then pass the
sequential lab number (e.g. `42`) as the `issueNumber` global arg.

### How it works

Every state transition (triage, plan, approve, implement, complete) posts a
structured lifecycle entry to the swamp-club API and transitions the issue's
status. The `triage` method additionally PATCHes the issue's `type` field to
match the classification.

Each lab issue has a sequential, human-friendly number (`#1`, `#2`, ...) used in
every lab URL — both the dashboard and the API. You can find an issue at
`https://swamp-club.com/lab/<number>`.

Classification types (`triage`) match swamp-club's issue types:

| Classification | swamp-club type |
| -------------- | --------------- |
| `bug`          | bug             |
| `feature`      | feature         |
| `security`     | security        |

Regressions are classified as `type: bug` with `isRegression: true` on the
classification record — swamp-club does not have a separate `regression` type.
When the introducing version can be identified, set `regressionIntroducedIn` to
the version string (e.g. `"2026.06.12.1"`) — this enables time-to-detection
metrics on the swamp-club side.

Status transitions in swamp-club:

| Method      | swamp-club status |
| ----------- | ----------------- |
| `start`     | open              |
| `triage`    | triaged           |
| `approve`   | in_progress       |
| `pr_merged` | shipped           |
| `complete`  | shipped           |

`link_pr` also records the PR on the swamp-club issue. Issues linked with
`link_issue` follow these transitions with the primary issue and get its PR;
`mark_duplicate` walks a duplicate to `shipped` with the canonical issue's PR.
See `.claude/skills/issue-lifecycle/references/linked-issues.md`.

### Setup

The model requires a swamp-club API key. The URL defaults to
`https://swamp-club.com`.

**Option 1: Environment variable (recommended)**

```bash
export SWAMP_API_KEY=swamp_your_key_here
```

The model reads `SWAMP_API_KEY` automatically and connects to
`https://swamp-club.com`.

**Option 2: Point at a local dev server**

```bash
export SWAMP_API_KEY=swamp_your_key_here
export SWAMP_CLUB_URL=http://localhost:8000
```

**Option 3: Global args on `swamp model create`**

```bash
swamp model create @swamp/issue-lifecycle issue-42 \
  --global-arg issueNumber=42 \
  --global-arg swampClubUrl=http://localhost:8000 \
  --global-arg swampClubApiKey=swamp_your_key_here --json
```

If no credentials are available, `start` fails immediately — swamp-club is
mandatory.

## Repository Configuration

The embedded skill reads repo-specific conventions from `agent-constraints/` at
the repository root. These files customize how triage, planning, adversarial
review, and implementation work in your repository:

| File                            | What it controls                            |
| ------------------------------- | ------------------------------------------- |
| `adversarial-dimensions.md`     | Review criteria and dimensions              |
| `planning-conventions.md`       | Analysis requirements, documentation checks |
| `triage-conventions.md`         | Codebase exploration and bug reproduction   |
| `implementation-conventions.md` | Build, verification, and PR conventions     |

All files are optional. If they do not exist, the skill uses generic defaults.
Create only the files you want to customize.

## Prerequisites

- swamp initialized in the repository (`swamp init`)
- `SWAMP_API_KEY` env var (or `swamp auth login`) for swamp-club access
- The target lab issue must already exist in swamp-club
- For `watch_pr`: the GitHub CLI (`gh`) on `PATH`, authenticated
