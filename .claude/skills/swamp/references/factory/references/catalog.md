# Factory kit catalog

Every published `@swamp/factory/*` extension: what it is, its methods, its
settings, the note it writes on the item, and its limits. Pull extensions
without a version (`swamp extension pull @swamp/factory/<name>`) so the latest
is used; each extension's own README is the final word.

## Contents

- How settings work (below)
- Ledgers: item, signals, plan, findings, evidence, decision, approval, lease,
  outputs, attestation, outcome
- Slots: source-payload, worker-agent, checker-command, checker-lens,
  decider-rules, decider-method, output-http, workspace-git, learner-rules
- Workflows: `verify`, `drive`, `heal`

**How settings work in general:**

- **Ledgers** take their settings through `open` with
  `--input 'settings:json={...}'`. They do not use globalArguments. The
  exception is `item`, which takes `globalArguments` (`fieldsSchema`,
  `noteSources`, `leases`).
- **Slot fillers** take globalArguments, set with `--global-arg` on
  `behavior create` or as `globalArgs:` on an `open` step. Those settings are
  saved ("pinned") at `open`, or at the first `check`/`decide`/`work` if nothing
  opened it. After that only `repin` changes them.
- **Calling `open` again** with the same settings does nothing. With different
  settings it answers `already_open`, naming the settings that differ (never
  their values), and the stage must stop.
- **No vault reference in settings:** every ledger and slot refuses one at
  `open`, `repin` and a first run, since swamp would save it masked. Each slot's
  supported place for a secret is in [rules.md](rules.md).
- **The full, current list** of a part's methods, arguments and settings is
  `swamp behavior type describe @swamp/factory/<name>` after a pull; this
  catalog gives what they mean and their traps.
- **Naming:** each item has its own ledgers, named `<item>-<ledger>`. A lease is
  named `lease-<resource>` instead.
- **Notes** are stored on the item as `note-<ledger>-<subject kind>`.
- **What a gate reads** in every note: `current`, `summary` (missing while the
  ledger is writing or once the note is void), `judgedAt`, `source`, `kind`,
  `subject`, `round` and `createdAt`. Never use `createdAt` to ask for fresh
  work.
- **Method kinds:** only the `.ts` files declare them, and the only declared
  kind is `kind: "read"`. Those methods are marked **[read]** below. All others
  are undeclared, which in practice means write.

---

## LEDGERS

### `@swamp/factory/item`

**What it is:** a ledger for the thing moving through a factory (issue,
incident, request). It has no states of its own: your process attaches a
lifecycle, and the gates read the notes that ledgers write onto the item. Every
method that changes it is refused until a process applies to it.

**Methods:**

- `open`: starts the item with `title`, and optionally `source` (`slot`, `ref`,
  `url`), `createdBy` and `fields`. It is the first transition of your process.
- `advance`: makes a version current, from `kind` and `digest`. A new digest
  starts a new round and voids that kind's notes; the same digest changes
  nothing. `newRound: true` asks for something to be judged afresh.
- `note`: stores a ledger's summary. Only the item's own ledgers can call it,
  and it refuses a subject that is not current.
- `link`: takes `rel` (such as `duplicate_of`), `to` and optionally `url`.
- `set_field`: takes `name` and `value`. Leaving out `value` removes the field.
- `show` **[read]**: everything (state, fields, links, current subjects, notes).
  Saved as `view-main`.
- `summary` **[read]**: the short form (title, state, current subjects, what
  each note says). Saved as `summary-main`. Its step outputs include
  `subjects.<kind>`, which `verify` and stages use.
- `repin`: takes `noteSources` and `leases` again from the current settings.
  Swamp refuses it unless your process has a transition for it, and it is
  normally left out.
- Your process must allow `note`, `link`, `set_field` and `advance` in every
  state. Only a state that waits on the approval ledger leaves `advance` out.

**Settings** (globalArguments; all optional, none has a default):

- `fieldsSchema`: `{version, schema}` in JSON Schema. `open` and `set_field`
  refuse fields that don't match it.
- `noteSources`: your own ledger types, lowercase, e.g. `["@local/review"]`. The
  kit's `findings`, `evidence`, `decision`, `plan`, `signals`, `outputs`,
  `outcome`, `approval` and `attestation` always count.
- `leases`: the lease behaviors this item may hold, e.g. `["lease-acme-42"]`.
- The lists are saved at `open`, or at the next `advance` if there are none yet.
  Changing them later does nothing until `repin`.

**Notes it keeps:** `subject-<kind>` holds the current version, with `at` for
when its round started.

**Example:**

```sh
swamp extension pull @swamp/factory/item
swamp behavior create @swamp/factory/item acme-42
swamp behavior run acme-42 open --input title="Fix the login page"
```

```yaml
globalArguments:
  fieldsSchema:
    version: "1"
    schema:
      type: object
      properties:
        lane: { type: string, enum: [fast, careful] }
      required: [lane]
```

**Limits and warnings:**

- It needs swamp 20261224.003533.0 or later (swamp-club#6370: a killed first run
  could leave a name that no run accepts).
- Notes come only from its own ledgers. Anything else is refused with
  `note_source_refused`: a person, an agent, a workflow step, an unlisted type,
  or a ledger writing as another.
- The names `findings`, `evidence`, `decision`, `plan`, `signals`, `outputs`,
  `outcome`, `approval`, `attestation`, `lease` and `lease-*` are reserved for
  the kit. A ledger of your own with such a name is refused until you rename it.
- If `repin` is allowed, anyone who can run the item by its type can bring lists
  of their own.

**Dependencies:** none.

### `@swamp/factory/signals`

**What it is:** a ledger of what came in for an item from outside: its events,
the signals they are about, and whether each is firing or resolved. It opens the
item for the first event, and the same event again changes nothing.

**Methods** (named `<item>-signals`):

- `prepare`: saves nothing. Run it before `open`, so a kill during its first run
  leaves nothing behind.
- `open`: saves the settings.
- `record`: takes in what a `receipt` names (a record of the source, at one
  version). Opens the item if it isn't open.
- `summary`: writes the note again for the current `subject`.
- `show` **[read]**: every signal and up to 500 of the newest events. Saved as
  `view-main`.
- `repin`: changes the settings.
- A new event makes the item's `event` subject a new version, which voids
  earlier decisions about it.

**Settings:**

- `source`: `{type, name}`, the one source whose events count. Receipts from
  others are refused.
- `item`: the item's settings, which this ledger opens the item with. Name your
  own `noteSources` here.
- No defaults are stated for either.

**Note `note-signals-event`, `summary` fields:**

- `firing`, `resolved`, `allResolved`, `reopened`
- `event` (`id`, `signal`, `status`, `at`, `isNewSignal`, `late`, `byHand`)
- `signals` (the last 50) and `more`
- `count`, `missed`, `firstSeen`, `lastSeen`
- `untrusted` (`title`, `url`, `fields`, `cut`)

**Example:**

```yaml
source: { type: "@swamp/factory/source-payload", name: grafana }
item:
  noteSources: ["@local/review"]
```

The README also has a whole alert process (TS) with the gates `says(\`
${summary}.allResolved\`)` and `says(\`!${summary}.allResolved\`)`.

**Limits and warnings:**

- The ledger never moves the item.
- Don't make `resolved` a final state: the item can fire again within the
  source's window.
- Treat ids and everything under `untrusted` as the sender's text.

**Dependencies:** `@swamp/factory/item`.

### `@swamp/factory/plan`

**What it is:** a ledger of how the work will be done, version by version. A
plan is a text plus named steps. Each new version becomes the item's current
plan, so reviews of the last one stop counting. The plan can optionally be
written to a file.

**Methods** (named `<item>-plan`):

- `open`: gives the ledger its settings.
- `write`: saves a plan from `body` and `steps` (`[{id,text}]`) and makes it
  current. Writing the same plan again keeps its version and its reviews.
- `export`: rewrites `file` from the current plan. Changes no version.
- `summary`: writes the note again.
- `repin`: new settings; judges the plan by them, and moves the file if `file`
  changed.
- `show` **[read]**: every version. Saved as `view-main`.

**Settings:**

| Setting         | Default                                    | Notes                                                                                               |
| --------------- | ------------------------------------------ | --------------------------------------------------------------------------------------------------- |
| `requiredSteps` | none, **must be set** (refused without it) | `[]` means no steps are required.                                                                   |
| `approval`      | `person`                                   | `person` or `none`.                                                                                 |
| `file`          | no file is written                         | Relative, ends in `.md`, no `..`, `.swamp` or `.git`, inside the repository; its folder must exist. |

**Note `note-plan-plan`, `summary` fields:** `version`, `steps`, `missing`,
`needsApproval`. A gate checks `current` and `size(...summary.missing) == 0`.
`judgedAt` is when this version was first written. Subject format:
`plan:<item>@sha256:<hash>#<round>`.

**Example:**

```sh
swamp extension pull @swamp/factory/plan
swamp behavior create @swamp/factory/plan acme-42-plan
swamp behavior run acme-42-plan open \
  --input 'settings:json={"requiredSteps":["rollback"],"file":"plans/acme-42.md"}'
swamp behavior run acme-42-plan write \
  --input body="Add a login page, since people cannot sign in." \
  --input 'steps:json=[
    {"id":"page","text":"Add the page and its test"},
    {"id":"rollback","text":"Turn off the login flag"}]'
```

The README also has a full process to copy (draft, in_review, approved,
needs_attention, rejected, done) and a conformance-check stage snippet.

**Limits and warnings:**

- Needs item 2026.12.23.5 or later.
- On a remote worker, `write`, `export` and `repin` are refused if a `file` is
  set.
- A ledger with a `file` must be opened first.
- It never overwrites a file it didn't write (a mark plus a checksum). An edited
  plan needs a person, and `export` won't repair it. The mark is no signature.
- Give each item its own file. After a failed write the file is gone.
- It compares step ids, never step content.
- Keep the plan outside the worker's folder. Give it to a lens with
  `documents: [plan]`, and to checker-command with `expectedFiles`.

**Dependencies:** none.

### `@swamp/factory/findings`

**What it is:** a ledger of problems found about a subject, who found them, and
what was done about each. It decides what blocks. A missing or failed checker
never counts as clean.

**Methods** (named `<item>-findings`):

- `open`: gives the ledger its settings.
- `record`: one verifier's full answer, with `verdict`
  (`pass`/`fail`/`error`/`skipped`), `findings` and `reason`, or a `receipt`
  `{behavior,name,version}`. It refuses an answer that contradicts itself: a
  `fail` with no findings, or an `error`/`skipped` with findings or without a
  reason.
- `dispose`: `accepted`/`wont_fix`/`deferred`/`rejected`/`resolved`/`open`, with
  a required `reason`.
- `summary`: writes the note again.
- `repin`: new settings.
- `outcome`: `result` (`pass`/`fail`/`attention`) and `why`, for the given
  `checkers` on a `subject`. An optional `attention: "<reason>"` forces
  `attention`. Read it from step outputs, never from `data.latest`.
- `answered` **[read]**: which `checkers` already answered about a `subject`
  `since` a time and need not run again. `verify` uses it.
- `blockers` **[read]**: what a repair has to fix. Saved as `blockers-main`.
- `show` **[read]**: saved as `view-main`.
- A finding has `severity`, `title`, and optionally `rule`, `detail`,
  `location{path,line}`, `tags`, `evidenceRefs` and `data`. Its id comes from
  verifier + rule + path.

**Settings:**

| Setting                      | Default                                              | Notes                                                                             |
| ---------------------------- | ---------------------------------------------------- | --------------------------------------------------------------------------------- |
| `requiredVerifiers`          | none, **must be set** (`open` is refused without it) | Per kind; an entry can be `{name,type,checker}`. A kind it leaves out is refused. |
| `severities`                 | `critical, high, medium, low`                        |                                                                                   |
| `blocking`                   | `critical, high`                                     |                                                                                   |
| `blockWhen`                  | only severities block                                | CEL over `finding`, `subject`, `verifier`.                                        |
| `acceptWhen`                 | **nobody can** dispose                               | CEL over `finding`, `subject`, `verifier`, `actor`, `disposition`.                |
| `sameBlockersTwice`          | `allow`                                              | `stop` adds `repeated: true`.                                                     |
| `dataSchema` / `kindSchemas` | any `data`                                           |                                                                                   |

**Note `note-findings-<kind>`, `summary` fields:** `blocking`, `open`,
`missingVerifiers`, `errored`, `verifiers` (verdict by name), `verifiedAt` (by
name), `repeated`.

**Example:**

```sh
swamp extension pull @swamp/factory/findings
swamp behavior create @swamp/factory/findings acme-42-findings
swamp behavior run acme-42-findings open \
  --input 'settings:json={"requiredVerifiers":{"plan":["security"]}}'
swamp behavior run acme-42 advance --input kind=plan --input digest=v1
swamp behavior run acme-42-findings record \
  --input subject=plan:acme-42@v1#1 --input verifier=security --input verdict=fail \
  --input 'findings:json=[{"severity":"high","title":"Query built from input"}]'
```

```yaml
acceptWhen: 'actor.initiatedBy in ["user:sam", "user:ann"] && finding.severity != "critical"'
```

```yaml
requiredVerifiers:
  commit:
    - { name: tests, type: "@swamp/factory/checker-command", checker: tests }
```

**Limits and warnings:**

- A gate needs either all three of `blocking`, `missingVerifiers` and `errored`
  at 0, or `blocking == 0` plus a pass by name
  (`summary.verifiers["tests"] == "pass"`).
- Name people by `actor.initiatedBy`, not `actor.kind`/`actor.id`.
- A disposition holds for one version only.
- Without `type`, the last answer recorded stands. Anyone who can run `record`
  can write under any verifier's name.

**Dependencies:** none.

### `@swamp/factory/evidence`

**What it is:** a ledger of facts about what happened (a check ran, a PR was
opened, a deploy finished). It keeps "never ran" apart from "ran clean".
Evidence can point at a swamp run record (a receipt), which marks it `ran`.

**Methods** (named `<item>-evidence`):

- `open`: gives the ledger its settings.
- `record`: a fact about a subject, replacing the last one of the same
  `kind`+`name`, with either `data` or a `receipt`.
- `has` **[read]**: whether there is evidence of a `kind`, optionally filtered
  by `name`, `ran`, `type`, `checker`. Read it as `steps.<step>.outputs.has`,
  never from `data.latest`.
- `summary`: writes the note again.
- `repin`: new settings.
- `show` **[read]**: saved as `view-main`.

**Settings:**

- `requiredEvidence`: per kind; **must be set** in practice, since a kind it
  leaves out is refused and `[]` means nothing is needed. Entries are a string
  `kind`, or `{kind,name,type,checker,ran}`.
- `dataSchema`, `kindSchemas`: optional.

**Note `note-evidence-<kind>`, `summary` fields:**

- `missing`: e.g. `check_run:tests (type @acme/tests, checker tests)`.
- `kinds`: by name, with `at`, `verified` and `ran`.
- A gate checks `size(...summary.missing) == 0`. Gate on findings for the
  verdict.

**Example:**

```sh
swamp extension pull @swamp/factory/evidence
swamp behavior create @swamp/factory/evidence acme-42-evidence
swamp behavior run acme-42-evidence open \
  --input 'settings:json={"requiredEvidence":{"commit":["pr"]}}'
swamp behavior run acme-42 advance --input kind=commit --input digest=4b1d0a
swamp behavior run acme-42-evidence record \
  --input subject=commit:acme-42@4b1d0a#1 --input kind=pr --input name=7
```

```yaml
requiredEvidence:
  commit:
    - pr
    - { kind: check_run, name: tests, type: "@acme/tests", checker: tests }
```

**Limits and warnings:**

- Evidence says something happened, not that it went well: a failed test run is
  evidence too.
- Set `type` wherever proof matters, and `checker` to accept only
  `<item>-<checker>`.
- `ran` proves that a swamp behavior saved the record, not that the behavior is
  honest. `verified` is a separate question: whether swamp knows who wrote the
  entry.

**Dependencies:** none.

### `@swamp/factory/decision`

**What it is:** a ledger of what was decided by rule, AI or person, and why.
Questions have fixed outcomes. When nobody can decide, the outcome is
`needs_person`. Overrides keep what they replaced.

**Methods** (named `<item>-decision`):

- `open`: gives the ledger its settings.
- `record`: a decider's answer. It takes only a `receipt`.
- `override`: takes `question`, `outcome` and `reason`. Allowed only if
  `overrideWhen` allows it.
- `outcome` **[read]**: where one question stands (fields below). Read it from
  step outputs, never `outcome-main`.
- `summary`: writes the note again.
- `repin`: new settings; judges every saved answer by them.
- `show` **[read]**: saved as `view-main`.

**Settings:**

- `questions`: per kind → per question; **must be set** in practice, since a
  kind it leaves out is refused and `{}` means nothing is asked. Each question
  has:
  - `outcomes`: `needs_person` is implicit and cannot be listed.
  - `deciders`: a type, or `{type,name}`.
  - `minConfidence`: without it, no AI answer is ever enough.
  - `precedence`: `true` means deciders are listed highest first and the first
    with an answer decides.
  - `ranked`: `true` means outcomes are listed highest first, so a rule can cap
    the deciders below it.
- `overrideWhen`: CEL over `actor`, `question`, `outcome`, `current`, `subject`.
  Without it **nobody can** override.

**Note `note-decision-<kind>`, `summary` fields:** `outcomes`, `missing`,
`decidedAt`, `overridden`, `attempts`, `capped`, `overruled`.

**`outcome` method outputs:** `outcome`, `why`, `source`
(`decider`/`override`/`none`), `by`, `blockers`, `attempts`, `unanswered`,
`capped`, `overruled`.

**Gate CEL** (`D` is `self.data["note-decision-plan"]`):

```
D != null && D.attributes.current && "summary" in D.attributes &&
"safe_to_automate" in D.attributes.summary.outcomes &&
D.attributes.summary.outcomes["safe_to_automate"] == "yes"
```

**Example:**

```sh
swamp extension pull @swamp/factory/decision
swamp behavior create @swamp/factory/decision acme-42-decision
swamp behavior run acme-42-decision open --input 'settings:json={
  "questions": {"plan": {"safe_to_automate": {
    "outcomes": ["yes", "no"],
    "deciders": ["@swamp/factory/decider-rules"]}}},
  "overrideWhen": "actor.initiatedBy in [\"user:sam\"]"}'
swamp behavior run acme-42 advance --input kind=plan --input digest=v1
```

The README also has a "rules first, then an AI" precedence example and two
workflow YAMLs: a stage that asks the rules then the AI, and an "In a workflow"
ask-once pattern using `guard: ${{ steps.asked.outputs.source != 'none' }}`.

**How the outcome comes about** (README's own list):

- An override stands until the subject changes.
- Not answering is not an answer: the question stays in `missing`.
- Everyone asked must answer.
- An AI's answers about one version are combined: different outcomes come to
  `needs_person`, and of the same outcome the lowest confidence counts.
- Deciders that disagree make it `needs_person`. A second decider is not a
  fallback; with `precedence` the first with an answer decides instead.
- There is no setting that turns "could not decide" into an answer.
- To decide again, use `advance --input newRound:json=true`.

**Limits and warnings:**

- Needs item 2026.12.23.3, decider-rules 2026.12.23.4 and decider-method
  2026.12.23.3, or later. Answers recorded before the ledger's own 2026.12.23.4
  are shown but do not count (overrides still do).
- Never gate with `!= "no"`. Never gate on `decidedAt`.
- A decider routes work; it does not approve for a person. Where one must say
  yes, use `approval`.
- A finding that arrives later does not reopen a decision, so have the gate read
  findings as well.

**Dependencies:** none.

### `@swamp/factory/approval`

**What it is:** a ledger of who said yes or no, to exactly which version. It
counts different people, keeps rejections, and can keep the author from
approving. How to use it in a process: [approvals.md](approvals.md).

**Methods** (named `<item>-approval`):

- `open`: gives the ledger its settings.
- `ask`: takes `subject`. Asks for the approvals of the item's current version.
  Asking again changes nothing.
- `answer`: takes `subject`, `approval`, `answer` (`approved`/`rejected`) and
  optionally `reason`. Counts for the person who started the run.
- `summary`: writes the note again.
- `repin`: new settings; judges every answer by them. A rejection stays.
- `show` **[read]**: every version with its answers. Saved as `view-main`.

**Settings:**

- `people`: **required.** Each person with every `user:` principal they sign in
  as, each under one person.
- `approvals`: **required.** Per kind of subject → per approval: `from`, `need`
  (1) and `apps` (none), how many people may count through each linked app.
- `author`: CEL over `item` and `notes` for the author's principal, such as
  `item.createdBy.initiatedBy`. They can't approve. Without it anybody in `from`
  can. List every author in `people`, or `ask` is refused.
- `refuseWhen`: CEL over `actor`, `item`, `subject`, `approval`, `answer` and
  `reason`. An answer is refused when it is true or fails.
- `signIn`: `required`, or `not_checked` for a factory without a server.

**Note `note-approval-<kind>`, `summary` fields:** `state`
(`waiting`/`approved`/`rejected`, for the whole kind), `approvals` (by name:
`state`, `need`, `approvedBy`, `canAnswer`), `subject`, `rejectedBy`, `author`,
`unchecked`, `clients`, `viaApps` (how many came through each app), `why`.

**Example:**

```sh
swamp extension pull @swamp/factory/approval
swamp behavior create @swamp/factory/approval acme-42-approval
swamp behavior run acme-42-approval open --input 'settings:json={
  "people": {"ann": ["user:ann"], "bob": ["user:bob"], "sam": ["user:sam"]},
  "approvals": {"plan": {"owner": {"from": ["ann", "bob", "sam"], "need": 2}}},
  "author": "item.createdBy.initiatedBy"}'
```

**Limits and warnings:**

- Needs swamp 20261230.210914.0 or later; 20261231.121002.0 on every serve for
  `apps`.
- It refuses answers from a service, a schedule, a webhook, an agent through
  MCP, a remote worker, a workflow that another one called, and any run without
  `--server`.
- One rejection rejects the whole kind. Approved or rejected is final for that
  version: ask again with a new one, or `newRound`.
- Nothing runs out by itself: nobody answers, and it waits.
- It stops honest mistakes, not a dishonest member of the team who can run the
  ledgers from a checkout of their own.

**Dependencies:** item.

### `@swamp/factory/lease`

**What it is:** a ledger for exclusive use of a shared thing (a workspace, an
environment, a deploy slot). It has one holder at a time and expires so that a
crash never blocks for good.

**Methods** (named `lease-<resource>`):

- `open`: gives the lease its settings.
- `acquire`: takes `subject`; returns `turn` and `workspace`. Refused while
  anybody holds it.
- `renew`: takes `subject` and `turn`. Refused with `lease_lost` on an old turn,
  or when the item has moved on.
- `release`: takes `subject` and `turn`. Idempotent.
- `claim`: takes `item`, `state`, `minutes`. Claims an item's stage, so that its
  work runs once. Doesn't fail when another run has it: read `won`, `turn`,
  `subject`, `entered` and `exhausted`. Needs no `open`, and nothing in the
  item's `leases`. From 2026.12.29.2 it fails, before any work, for an item
  whose last move was cut off (An item that lost a move in
  [process-and-stages.md](process-and-stages.md)).
- `keep` **[read]**: takes the claim's `turn`; answers `mayWork`, `mine` and
  `lost`. A stage's guards call it. After a crash it takes the claim over when
  the process that had it is surely gone.
- `break`: needs a `reason`. Allowed only if `breakWhen` allows it.
- `repin`: new settings. The holder keeps the time they have.
- `show` **[read]**: saved as `view-main`.

**Settings:**

| Setting     | Default        | Notes                                                                                                                       |
| ----------- | -------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `workspace` | names no place | `{path, worker}`. The path's last folder must equal the lease name without `lease-`; on a remote worker it starts with `/`. |
| `term`      | `10` minutes   |                                                                                                                             |
| `maxHold`   | `240` minutes  |                                                                                                                             |
| `maxClaims` | `3`            | How often a stage may be claimed for one entry into its state.                                                              |
| `breakWhen` | **nobody can** | CEL over `actor`, `holder`.                                                                                                 |

How a stage uses `claim` and `keep`:
[process-and-stages.md](process-and-stages.md).

**Note `note-lease-<resource>-<kind>`:** `{ held, until, turn, ended }`. `held`
stays true after expiry, so compare `until` with the time and never gate on
`held` alone. The item takes it only from leases in its `leases` setting.

**Example:**

```sh
swamp extension pull @swamp/factory/lease
swamp behavior create @swamp/factory/item acme-42 \
  --global-arg 'leases:json=["lease-acme-42"]'
swamp behavior create @swamp/factory/lease lease-acme-42
swamp behavior run lease-acme-42 open \
  --input 'settings:json={"workspace":{"path":"work/acme-42"},"term":60}'
swamp behavior run lease-acme-42 acquire --input subject=plan:acme-42@v1#1
```

The README also has a full stage YAML: open, look, acquire, work, release with
`condition: { type: completed }`.

**Limits and warnings:**

- Needs item 2026.12.23.6 or later.
- Set `term`, and a claim's `minutes`, longer than your longest stage. What you
  can rely on ends there: a claim's turn has one holder; one run does a stage's
  work at a time, for its claim's `minutes`; one run is in the workspace at a
  time, for the `term`. Once the time is up the next run gets its turn, and
  nobody stops the one still working.
- It does not check who calls: `turn` guards against mistakes, not people.
- Nothing happens when the time is up.
- It cannot see overlapping paths or links.

**Dependencies:** none.

### `@swamp/factory/outputs`

**What it is:** a ledger of what an item shows outside (a chat message, a
ticket) and whether it does. It works out the content itself from rules in its
settings, records each attempt before anything is sent, and retries. The item
never waits for a delivery.

**Methods** (named `<item>-outputs`):

- `prepare`: saves nothing; run it before `open`.
- `open`: saves the settings.
- `render`: works out what each purpose should show now.
- `begin`, `record`, `inspect`, `inspected`: for the output only.
- `retry`: takes `purpose`, plus `id=...` or `looked:json=true`.
- `summary`: writes the note again.
- `show` **[read]**: everything.
- `repin`: new settings; new content comes with the next `render`.

**Settings:**

- `purposes.<purpose>`: each has:
  - `output`: `{type,name}`, the only behavior that may deliver it.
  - `content`: CEL over `item` (`name`, `title`, `state`, `fields`, `links`) and
    `notes` (e.g. `notes.findings_commit`).
  - `when`: optional CEL.
- No defaults.

**Note `note-outputs-out_<purpose>`, `summary` fields:** `state`
(`delivered`/`behind`/`stuck`), `purpose`, `output`, `id`, `deliveredAt`,
`behindSince`, `attempts`, `nextAt`, `reason`, `unsure`.

**Example:**

```yaml
purposes:
  incident_message:
    output: { type: "@swamp/factory/output-http", name: discord }
    content:
      title: item.title
      state: item.state
      firing: '"signals_event" in notes ? notes.signals_event.firing : 0'
    when: item.state != "new"
```

```sh
swamp behavior run alert-1-outputs retry --input purpose=incident_message
```

The README also has an incident process with `triggers` that signal workflow
`outputs`.

**Limits and warnings:**

- `behind` backs off 1, 2, 4 minutes and so on, up to an hour. `stuck` needs a
  person.
- **A late report never decides by itself.** An attempt that reports after it
  was given up (a machine that slept, a `retry` meanwhile) makes the purpose
  `stuck`, with `reason` naming every id it knows; new content doesn't hide it.
  Look at the target, keep one object at most, then `retry` with its id, or
  `looked` when there is none. Only a report sure it made nothing, or one naming
  the id already known, changes nothing.
- When an output can `reconcile`, its report is saved as `reconciled-<purpose>`.
- Don't gate a stage on `delivered`.
- The process must allow `advance` and `note` in every state, final ones
  included. Only a state that waits for an approval leaves `advance` out. From
  2026.12.31.1, `render` works there while the content is the same as before,
  and is refused otherwise: run the workflow once before the item moves there
  ([approvals.md](approvals.md)).
- Content is saved in the clear.
- Needs item 2026.12.24.1 or later; an older item needs
  `noteSources: ["@swamp/factory/outputs"]`.
- A kill in the very first run leaves "no behavior definition".
  `swamp data prune` clears it, along with your other data without a definition:
  run it with `--dry-run --json` first, and only if all it lists may go. It
  leaves out others' data; `--include-others` deletes that too, for everyone.

**Dependencies:** `@swamp/factory/item`.

### `@swamp/factory/attestation`

**What it is:** a ledger that writes down what let one version through: the
checks, evidence and decisions behind it, and who gave them. A record, not a
signature.

**Methods** (named `<item>-attestation`):

- `open`: gives the ledger its settings.
- `assemble`: takes `subject` and optionally `process` (`digest`, `version`: the
  rules the item followed). Writes the document. When something is missing it
  writes none and doesn't fail: the note says so.
- `check`: takes `subject`. Whether the document still says what the ledgers
  say: `matches`, `missing`, `intact`, `changed`. Saved as `view-check`.
- `summary`, `repin`
- `show` **[read]**: every subject with its document. Saved as `view-main`.

**Settings:** `requires` (**required**): per kind of subject, the notes it
needs, by name without `note-`:
`{"commit": ["findings-commit", "evidence-commit"]}`. An empty list asks for
none.

**Note `note-attestation-<kind>`, `summary` fields:** `complete`, `missing`,
`digest`, `at`, `subjects`. Gate on `current` and `complete == true`.

**In a process:** a short stage after the work runs `assemble`, and the way to
`done` needs the note. Keep your own gates on findings and approvals: it refuses
neither blocking findings nor a missing approval. The README has the whole
change, with a method that hashes the process's rules.

**Limits and warnings:**

- The note is void once anything it covers gets a new version, also of another
  kind. Run `assemble` again.
- It holds no titles or reasons, since strangers may have written them.
- Needs item and decision 2026.12.31.1 or later. After upgrading decision, run
  its `summary` for a version it had already decided.

**Dependencies:** none.

### `@swamp/factory/outcome`

**What it is:** a ledger of what became of finished work: reverted, reopened,
came back, rated, or nothing reported. Beside the first report it keeps a copy
of the checks and decisions that had let the work through.

**Methods** (named `<item>-outcome`):

- `open`: gives the ledger its settings.
- `record`: takes `subject`, `kind` (`reverted`, `reopened`, `recurred`,
  `rating` or your own), `ref` (the commit, ticket or survey it is about), and
  optionally `reason`, `data`, `by`. The same `subject`, `kind` and `ref` count
  once.
- `settle`: takes `subject`. The watch over it has ended.
- `summary`, `repin`
- `show` **[read]**: saved as `view-main`.

**Settings:** `requiredOutcomes` (**required**): per kind of subject, `settled`
or kinds of report: `{"commit": ["settled"]}`. Optional `dataSchema` and
`kindSchemas`.

**Note `note-outcome-<kind>`, `summary` fields:** `missing`, `settled`,
`nothingReported`, `kinds` (`count` and `at` of each).

**In a process:** a state `watching` with only a timer (two weeks, say), then a
short stage that runs `settle`, then `done`. The README has the whole change.

**Limits and warnings:**

- It looks for nothing itself: a person or a webhook's workflow reports reverts.
- Record nothing before the work is out. The copy is made once, at the first
  `record` or `settle`, and never changes.
- Let no gate open because an outcome is good. `reason` and `data` are a
  stranger's text: give them to no AI as instructions.
- Needs item 2026.12.30.5 or later.

**Dependencies:** none.

---

## SLOTS

### `@swamp/factory/source-payload` (`source@1`)

**What it is:** a slot filler that turns any webhook payload into events on
items, configured in CEL. It takes all of a payload or nothing, saves before
anything slow runs, never decides, and never asks an AI.

**Methods:**

- `open`: pins the settings. It takes nothing in before `open`.
- `receive`: takes `payload` and `delivery` (use `${{ run.id }}`). It calls
  nothing else.
- `resolve`: takes `item`, `delivery` and optional `when`, so your process can
  close an item.
- `undelivered` **[read]**: takes `delivery`; lists items whose signals ledger
  is behind.
- `repin`.

**Settings** (no stated defaults unless noted):

- `items`: name prefix for its items.
- `events`: CEL; without it the payload is one event.
- `eventId`, `signalId`, `status`, `statuses` (`firing`/`resolved`), `at`,
  `title`, `url`, `fields`, `correlateBy`.
- `windowMinutes`: default 240.
- `limits`: events 200, text 1000, fields 8000.
- Which fields are strictly required isn't stated. In practice it needs `items`,
  `eventId`, `signalId` and `status`, plus `statuses` when the sender's words
  aren't `firing`/`resolved`.

**What it writes:** its own `delivery-<id>` record (`attributes.items` with
`item`/`receipt`). The signals ledger then writes `note-signals-event`.

**Example (Grafana):**

```yaml
# grafana
items: alert
events: payload.alerts
eventId: "[event.fingerprint, event.status, event.startsAt, event.endsAt]"
signalId: event.fingerprint
status: event.status
at: 'event.status == "resolved" ? event.endsAt : event.startsAt'
title: '"alertname" in event.labels ? event.labels.alertname : "Alert"'
url: '"generatorURL" in event ? event.generatorURL : ""'
fields:
  labels: event.labels
  annotations: '"annotations" in event ? event.annotations : {}'
```

```sh
swamp serve --webhook '/hooks/grafana:intake:@env=GRAFANA_SECRET:generic:x-grafana-alerting-signature'
```

The README also has Axiom and GCP settings, the `intake` workflow (receive →
prepare → open → record) and the scheduled `intake-again`.

**Limits and warnings:**

- Verifying that a request is genuine is the webhook route's job, not this
  filler's.
- Changing `items`, `signalId` or `correlateBy` orphans open items.
- It remembers the last 1000 event ids per item.
- Webhooks run one at a time by default (`--max-concurrent-webhook-runs`). A
  turn at `receive` is given up after 60 s.
- Give nobody `receive` or `resolve`.
- A Pub/Sub push must be unwrapped first.
- Leave changing values out of `eventId`.

**Dependencies:** `@swamp/factory/item`, `@swamp/factory/signals`.

### `@swamp/factory/worker-agent` (`worker@1`, `repair@1`)

**What it is:** a slot filler that has Claude Code or Codex carry out an
approved plan as one commit. The agent works in a fresh clone, inside its CLI's
sandbox, within a lease and a budget. It repairs its own commit from blocking
findings. Platforms: darwin/linux, aarch64/x86_64.

It carries its own copy of the agent runner, so the agent runs where the
workspace is, even on a remote worker; it can't use another runner type. For
another agent or sandbox, replace the worker as a whole with your own filler
that passes `worker@1` (and `repair@1` to repair).

**Methods** (from the `.ts`; the README has no methods table):

- `open`
- `work`: takes `subject` (plan or commit).
- `state`: `repairs: true`, `stop` after a usage limit, and `exhausted` when the
  budget for this version of the plan is used up. `verify` passes it on as why a
  repair stopped, without changing the result.
- `tidy`: removes what a failed attempt left.
- `repin`

**Settings** (no defaults on the first five; all **must be set**):

| Setting        | Default                                  | Notes                                                                                                     |
| -------------- | ---------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| `lease`        | **refused without it**                   |                                                                                                           |
| `approvedWhen` | **refused without it**                   | CEL over `subject`, `item`, `notes`. Unreadable counts as false.                                          |
| `scope`        | **refused without it**                   | Globs; a change outside scope refuses all of the work.                                                    |
| `budget`       | **refused without it**                   | `{usd, minutes, attempts}`. Claude needs `usd`; Codex cannot stop at a cost. `attempts` includes repairs. |
| `agent`        | **refused without `version`**            | `{provider, version, auth, apiKeyEnvVar}`. Claude Code 2.1.223 or later.                                  |
| `model`        | the CLI's default                        |                                                                                                           |
| `effort`       | the CLI's default                        |                                                                                                           |
| `prompt`       | only the plan and scope                  |                                                                                                           |
| `setup`        | the agent starts at once                 | Runs with no sandbox.                                                                                     |
| `setupInputs`  | **refused** if `setup` is set without it |                                                                                                           |

**What it writes:**

- Advances the item's `commit` to the new commit.
- Evidence of kind `work` on the commit: plan, `paths`, worker/model, `tries`,
  `spent` (`{ costUsd, unknown }`), and `repairs` for a repair. Each of the
  `tries` has `usage.durationMs`: how long the agent worked, for Claude and
  Codex alike.
- On failure, the same evidence on the plan, with a `reason`. A failed repair
  leaves evidence of kind `repair` on the commit.
- Commit trailer: `Factory-Subject: plan:acme-42@sha256:...#1`.

**Example:**

```sh
swamp behavior create @swamp/factory/worker-agent acme-42-worker \
  --global-arg lease=lease-acme-42 \
  --global-arg 'approvedWhen=notes.approval.state == "approved" && !notes.approval.unchecked' \
  --global-arg 'agent:json={"version":"2.1.357","auth":"cli"}' \
  --global-arg 'scope:json=["src/**","docs/**"]' \
  --global-arg 'budget:json={"usd":5,"minutes":30,"attempts":5}'
swamp behavior run lease-acme-42 acquire --input 'subject=plan:acme-42@...#1'
swamp behavior run acme-42-worker work --input 'subject=plan:acme-42@...#1'
```

The README also has a full build stage YAML (open-lease, open-worker,
open-tests, look, acquire, work, verify with `repairWith`, release with
`always`) and this evidence requirement:

```yaml
requiredEvidence:
  plan: []
  commit:
    - { kind: work, type: "@swamp/factory/worker-agent", checker: worker }
    - { kind: check_run, name: tests }
```

**Limits and warnings:**

- Workspace setup:
  - Name the behavior `<item>-worker` or `<item>-*`.
  - `work/` must be untracked.
  - Lease `term` ≥ `budget.minutes` + 2.
  - Give the lease a `maxHold` that covers all rounds.
- Repair:
  - Repair only in a stage whose own checkers cover its whole gate.
  - Keep a check against the plan in that stage.
  - Findings are untrusted: at most 50, 2,000 characters each.
  - It repairs only its own last commit.
- Running it:
  - On S3/GCS, run it through `swamp serve`.
  - Nothing pushes.
  - Run `tidy` when the item is done.
  - On a remote worker, give `work` and `verify` `labels` and `writes: true`,
    and an absolute `workspace.path`. `checker-lens` works there too, from
    2026.12.27.1.
- Machine and sandbox:
  - No Windows.
  - The sandbox doesn't limit reading, and blocks network for commands.
  - No git hooks or filters run.
  - Up to 2× repo disk space per item.
  - No submodules or LFS.
  - A name that differs only in case from another in the same commit is refused;
    a folder renamed only by case is taken as git takes it.
  - A fully detached process can outlive the agent.
  - agent-runner's code is copied in.

**Dependencies:** item, plan, lease, evidence, findings.

### `@swamp/factory/checker-command` (`checker@1`)

**What it is:** a slot filler that runs a command (tests, linter, scanner). The
exit code gives the verdict, and an optional regex turns output lines into
findings. A missing, timed-out or killed command is an error.

**Methods:**

- `open`: saves settings, checks nothing.
- `check`: takes `subject`.
- `repin`

**Settings:**

| Setting         | Default                       | Notes                                                                                                                             |
| --------------- | ----------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `verifier`      | **refused without it**        |                                                                                                                                   |
| `command`       | **refused without it**        | argv list, no shell.                                                                                                              |
| `workingDir`    | the swamp repository          | Must be absolute on a remote worker.                                                                                              |
| `timeout`       | 600 s                         |                                                                                                                                   |
| `passCodes`     | `[0]`                         |                                                                                                                                   |
| `skipCodes`     | none                          |                                                                                                                                   |
| `severity`      | `high`                        |                                                                                                                                   |
| `pattern`       | see README                    | Named groups `message`, `file`, `line`, `severity`, `rule`.                                                                       |
| `severityMap`   | `severity` for all            |                                                                                                                                   |
| `severities`    | `critical, high, medium, low` |                                                                                                                                   |
| `env`           | none                          |                                                                                                                                   |
| `bind`          | `none`                        | Always `git` for a commit.                                                                                                        |
| `expectedFiles` | none                          | `{ <subject kind>: <file> }`: the file must be the item's current version of that kind (its digest, `sha256:<hash>`, is checked). |

**What it writes:** a run record with
`evidence:{kind:check_run,name:<verifier>}`. Then findings `record` with a
receipt, and for pass/fail also evidence `record`. These feed
`note-findings-<kind>` (`verifiers`, `blocking`, `missingVerifiers`, `errored`,
`verifiedAt`) and `note-evidence-<kind>` (`missing`).

**Example:**

```sh
swamp extension pull @swamp/factory/checker-command
swamp behavior create @swamp/factory/checker-command acme-42-tests \
  --global-arg verifier=tests \
  --global-arg 'command:json=["deno","test"]' \
  --global-arg workingDir=/work/acme-42
swamp behavior run acme-42-tests check --input subject=commit:acme-42@<sha>#1
```

```yaml
pattern: '^(?<file>[^:]+):(?<line>\d+): (?<severity>\w+) (?<message>.*) \[(?<rule>[^\]]+)\]$'
```

```sh
swamp access grant create --subject user:sam --allow run \
  --on behavior:acme-42-tests --methods check
```

**A check of a commit runs in a fresh copy of that commit** (from 2026.12.26.3),
in a private folder, removed afterwards. The copy is compared with the commit's
whole tree, by type, after `setup` and after the command, so nothing in the
workspace can make it pass on code that is not in the commit. The workspace only
has to contain the commit. Paths in `workingDir` and `files` map into the copy
as written, never through a link in the workspace.

- `setup`: a command run in the copy before the check (`npm ci`, `deno cache`);
  a failure is an error, not a fail. Checks that relied on the workspace's
  `node_modules` or build output need it, and it runs at every check.
- An argument exactly equal to an `expectedFiles` path becomes that file's full
  path (not inside `sh -c`); the evidence keeps the command that ran.
- A command comparing with a branch (a diff against `main`) trusts the branch as
  the workspace has it.

**Limits and warnings:**

- Needs findings 2026.12.23.1 and evidence 2026.12.23.2 (2026.12.23.2/.3 to
  require a checker by name).
- Ask for it by name + type in the ledgers.
- `already_open` means stop.
- One `workingDir` per item.
- Secrets in the command or output are stored in the clear; use `env`. A
  variable `env` names that is unset or empty is an error, and the command
  doesn't run; leave an optional one out and default it in the command. A vault
  reference in any setting is refused. Its environment is only `PATH`, `HOME`,
  `TMPDIR`, `LANG` plus what `env` names.
- A timeout doesn't kill grandchildren.
- It runs one check at a time.
- At most 200 findings.
- Checks run before 2026.12.24.1 on a remote worker may be false passes: run
  them again.
- With `--steps-require-explicit-grant`, a granted user also needs `record` on
  findings/evidence and `note` on the item, and `summary` on the item when
  `expectedFiles` is set.

**Dependencies:** item, findings, evidence.

### `@swamp/factory/checker-lens` (`checker@1`)

**What it is:** a slot filler that has an AI agent (Claude or Codex, via
`@swamp/agent-runner`, read-only) review a subject from one angle given as a
prompt. It must answer with structured findings; anything else is an error.

**Methods:**

- `open`
- `check`: takes `subject`.
- `repin`

**Settings:**

| Setting         | Default                       | Notes                                                                                                                                                                            |
| --------------- | ----------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `verifier`      | **refused without it**        |                                                                                                                                                                                  |
| `runner`        | **refused without it**        | `{settings:{version,auth,provider,...}}`, a runner name, or `{type, settings}` for another runner type. `apiKey` is refused; use `apiKeyEnvVar`.                                 |
| `prompt`        | **refused without it**        |                                                                                                                                                                                  |
| `model`         | the runner's own              | **Required** when `runner` is `settings`.                                                                                                                                        |
| `files`         | none                          | Relative to `workingDir`.                                                                                                                                                        |
| `effort`        | the agent's own               |                                                                                                                                                                                  |
| `severities`    | `critical, high, medium, low` |                                                                                                                                                                                  |
| `workingDir`    | no files, only text           | The folder the agent may read; see below. Without it, `files` and `expectedFiles` are relative to the swamp repository.                                                          |
| `reads`         | `workingDir`                  | `machine` gives the agent a shell and lets it read whatever its user can.                                                                                                        |
| `maxCostUsd`    | no limit                      | At least 0.01; a review over it is an `error`. Looked at between turns, so a review can cost more. Not for Codex.                                                                |
| `diffFrom`      | the commit's parent           | The branch the work started from, for the diff of a commit.                                                                                                                      |
| `bind`          | `none`                        |                                                                                                                                                                                  |
| `expectedFiles` | none                          | From 2026.12.27.3, a file outside `workingDir` is sent as text, checked against its digest; before, the sandboxed agent couldn't read it. For the plan, use `documents: [plan]`. |
| `documents`     | none                          | Ledger documents the lens reads into its task, such as `[plan]`, bound to the item's current version. Needed on a remote worker.                                                 |

**What it writes:** the same as checker-command. It creates `<lens>-runner`.

**Another runner type** (`runner: {type, settings}`) needs a `run` method that
takes `prompt`, `readOnly`, `persistSession`, `workingDir`, `outputSchema` and
`model`, and writes a `runResult` record whose `output` is JSON text with
`verdict` (`pass`, `fail` or `error`), `reason` and `findings`, with `exitCode`
0. A stand-in with no model is in
[example-change-review.md](example-change-review.md).

**Example:**

```sh
swamp extension pull @swamp/factory/checker-lens
swamp behavior create @swamp/factory/checker-lens acme-42-security \
  --global-arg verifier=security \
  --global-arg 'runner:json={"settings":{"version":"2.1.358","auth":"cli","provider":"claude"}}' \
  --global-arg model=claude-opus-5-6 \
  --global-arg prompt="Look for ways someone could read data that is not theirs." \
  --global-arg 'files:json=["plan.md"]' \
  --global-arg workingDir=/work/acme-42
swamp behavior run acme-42-security check --input subject=plan:acme-42@v1#1
```

**The agent always runs in its CLI's sandbox, without the project's or the
user's own settings** (from 2026.12.26.3), so the code under review can't make
the CLI run a program. That needs Claude Code 2.1.316 or later, or Codex 0.156.0
or later, and on Linux `bubblewrap` and `socat` (Claude) or user namespaces
(Codex); without them the check is refused, naming what is missing. A runner of
another type must accept `sandbox` and answer `sandboxed: true`, and, from
2026.12.28.1, accept `reads` and answer `reads: workingDir` (not sent with
`reads: machine`). It reviews a fresh copy of the commit, as checker-command
does.

**What the agent can read** (from 2026.12.28.1), with `Read`, `Glob` and `Grep`
and no shell for Claude:

- For a commit: a fresh copy of its files, with its message and diff in the
  task.
- For anything else: the files in `workingDir`. Keep secrets out of it.
- Without `workingDir`, or when the swamp repository is in it: no files, only
  the text of `files`, `expectedFiles` and `documents`; if they name nothing,
  the check is an error. This, like a commit's copy, needs a cache folder only
  this user can write to, which one under the system's temporary folder isn't.

A file named in `files` or `expectedFiles` outside the agent's folder is sent as
text. One reached by a link, a hard link, or one in `.swamp` ends the check as
an error.

**A setting that would do nothing is refused** at `open` and `repin`, naming it:
one agent-runner doesn't have, one the lens sets itself (`sandbox`), or a rule
outside its place (`providerConfig.claude.disallowedTools`, not
`providerConfig.disallowedTools`).

**Limits and warnings:**

- **On a remote worker** (from 2026.12.27.1) it reviews a fresh copy of the
  commit there. It needs an absolute `workingDir`, `runner.settings` for
  `@swamp/agent-runner` (a named runner or another type is refused), and
  `documents: [plan]` for the plan's text, bound to the item's current plan (a
  plan over about 128 KB is an error). No runner record is saved there; usage
  and cost are in the check's details.
- `runner_exists` means the runner was not made by this lens.
- One runner per lens per item; waiting more than a minute is an error.
- Prompt injection is possible. Also require a non-AI checker or a person where
  it matters.
- Every check costs money.
- Two reviews of the same text can differ.
- With `--steps-require-explicit-grant`, a user also needs `run` on
  `<lens>-runner` and `model:@swamp/agent-runner`.

**Dependencies:** item, findings, evidence, `@swamp/agent-runner`.

### `@swamp/factory/decider-rules` (`decider@1`)

**What it is:** a slot filler that answers questions with your CEL rules. The
first rule that holds decides, and blockers are kept with their values.

**Methods:**

- `open`
- `decide`: takes `question`, `subject` and optional `inputs`.
- `repin`

**Settings** (no defaults):

- `questions`: `{question: [{name, outcome, when:{cond:{check, value}}}]}`.
  Conditions read `subject`, `item`, `notes` and `inputs`. A rule without `when`
  always holds.
- `caps`: `{question: [{name, atMost, when}]}`, which needs `ranked` +
  `precedence` in the ledger.

**What it writes:** a run record, then decision `record` →
`note-decision-<kind>` (`outcomes`, `missing`, …). `details.noRule` and
`details.atMost` carry the no-rule flag and caps.

**Example:**

```yaml
questions:
  safe_to_automate:
    - name: risky_area
      outcome: "no"
      when:
        area: { check: 'item.fields.area == "billing"' }
    - name: small_and_clean
      outcome: "yes"
      when:
        lines: { check: "inputs.lines <= 500", value: inputs.lines }
        clean:
          check: "notes.findings.blocking == 0 && notes.findings.missingVerifiers == 0 && notes.findings.errored == 0"
          value: notes.findings.blocking
```

**Limits and warnings:**

- A condition that can't be evaluated means "did not answer", and later rules
  are not tried. Guard fields with `in`.
- Caps count only when no rule holds.
- `inputs` with secret-like names (`token`, `api_key`, …) are refused; only
  names are checked.
- With `--steps-require-explicit-grant`, a user also needs `record` on decision
  and `note`/`show` on the item.

**Dependencies:** item, decision.

### `@swamp/factory/decider-method` (`decider@1`)

**What it is:** a slot filler that answers by calling any behavior's method (Jev
via `@swamp/typesafe-ai`, a classifier, an HTTP call), configured in CEL. An
error, timeout, outcome that wasn't offered, or missing confidence always means
a person decides.

**Methods:**

- `open`
- `decide`: takes `question`, `subject` and optional `inputs`.
- `repin`

**Settings** (no defaults stated except `timeoutSeconds`):

- `questions`: `{ask, outcomes}`.
- `behavior`: a name, or `{type, settings}`, which creates `<decider>-called`.
- `method`, `args` (CEL), `resource`, `outcome` (CEL), `confidence` (CEL),
  `model`, `scores`.
- `timeoutSeconds`: 60.

**What it writes:** the same as decider-rules. It always signs as an agent, so a
confidence is required.

**Example:** `triage.yaml`, the Jev example:

```yaml
questions:
  safe_to_automate:
    ask: Can this plan be carried out without a person watching?
    outcomes:
      "yes": It is small, easy to undo and needs no decision from a person.
      "no": It is risky, hard to undo or leaves something to decide.
behavior:
  type: "@swamp/typesafe-ai"
  settings:
    baseUrl: https://api.typesafe.ai
    timeoutMs: 10000
    maxRetries: 1
method: choice
args:
  state: '{"title": item.title, "fields": item.fields, "notes": notes, "inputs": inputs}'
  instructions: question.ask
  criteria: outcomes
outcome: output.choice
confidence: output.probabilities[output.choice]
model: output.model
scores:
  jev_confidence: output.confidence
timeoutSeconds: 30
```

```sh
swamp behavior run @swamp/factory/decider-method open acme-42-triage \
  --input-file triage.yaml
```

The README also has a `@keeb/rote-classifier` example.

**Limits and warnings:**

- Swamp can't stop the called method, so lower its own limits too.
- Write `confidence: "1.0"` only for fixed rules, never for an AI.
- Secret-like names are refused.
- `@swamp/typesafe-ai` keeps the `state` it is sent.
- Named settings of the called behavior are sent on every call; unnamed ones can
  be changed by others.

**Dependencies:** item, decision.

### `@swamp/factory/output-http` (`output@1`)

**What it is:** a slot filler that makes one object in any HTTP API (a chat
message, a ticket) show what the outputs ledger says: create, update, or
recreate when gone. It is configured in CEL, its text is sanitised, secrets come
from the vault, and it sends only to pinned hosts and secrets.

**Methods:**

- `open`: sends nothing.
- `deliver`: takes `item` and `purpose`.
- `reconcile`: takes `item` and `purpose`; asks the target, through `read`,
  whether a delivered object still shows its content. Never makes an object.
- `repin`

**Settings** (README: "There are no defaults for where to send or what counts as
gone"):

- `hosts`, `secrets` (vault refs), `create`, `update`, `id`, `gone`.
- `find` + `found`, or else `whenUnsure` (`resend` or `person`) is **required**.
- `retryAfter`, `reason`, `text` (`escape`, `longest`).
- `replyStatus`: CEL for a target that answers 200 when it refuses, as Slack
  does: the status to act on instead. When it gives none, nothing counts as
  done.
- `timeoutSeconds`: at most 10.
- `read`: a GET by `id`, and `same` (CEL: does it show the content). Without it,
  `reconcile` answers `unknown`.
- `reconcile: { restore: true }`: put back, once, what somebody changed by hand.
  Without it a change is only reported.
- `allowHttp`: localhost only.

**What it writes:** through the outputs ledger's `begin`/`record` →
`note-outputs-out_<purpose>`.

**Example** (Discord webhook):

```yaml
# discord-webhook
hosts: [discord.com]
secrets:
  webhook: ${{ vault.get(ops, discord-webhook) }}
create:
  method: POST
  url: secrets.webhook + "?wait=true"
  body: |
    {
      "content": "**" + content.title + "**\n" + content.state,
      "allowed_mentions": {"parse": []},
      "flags": 4
    }
update:
  method: PATCH
  url: secrets.webhook + "/messages/" + id
  body: |
    {
      "content": "**" + content.title + "**\n" + content.state,
      "allowed_mentions": {"parse": []},
      "flags": 4
    }
id: body.id
gone: status == 404 && body.code == 10008
retryAfter: body.retry_after
reason: string(body.code) + " " + body.message
whenUnsure: resend
text: { escape: '\*_~`|<>[]()#-@:', longest: 500 }
```

The README also has settings for a Discord bot with `find`, for Slack to ask for
an approval, and for a pull request on GitHub or Forgejo; and the workflows
`outputs` (by signal), `outputs-again` and `outputs-reconcile` (cron). Give each
step of `outputs` a guard when a stage calls it ([approvals.md](approvals.md)).

**Limits and warnings:**

- `whenUnsure: resend` is at-least-once: there may be two objects.
- A cut-off attempt waits up to 50 s.
- `reconcile` reports `same`, `different`, `gone` (the purpose goes `stuck`: a
  person decides), `unknown` or `not_asked`, and `did` (`nothing`, `will_edit`,
  `needs_person`). `restore` overwrites what a person wrote; after `gone`, new
  content makes a new object.
- Changing a secret means nothing is sent until `repin` (it keeps a digest of
  each).
- Secrets only in `secrets`, used in `url` and `headers`; a vault reference in
  any other setting is refused.
- `swamp serve` polls for changes about every 30 s.
- Both workflows must `open` with the same settings.

**Dependencies:** item, outputs.

---

### `@swamp/factory/workspace-git` (`workspace@1`)

**What it is:** a slot filler that makes an item's own clone of your repository
on whichever machine works on it, and gets the commit from there to a branch at
your remote. The work outlives the machine, and the machine where the agent
works never needs the right to push.

**Methods** (one behavior per item, `<item>-workspace`):

- `open`
- `prepare`: takes `subject` (the plan the lease is held for) and optional
  `abandon`. Makes the workspace at the base, or as it was last saved; leaves an
  existing one exactly as it is.
- `save`: takes `subject`. Puts the branch, and the worker's `refs/factory/`,
  into swamp (at most 100 MB, counting only what the remote lacks; larger is
  refused, never cut).
- `push`: takes `subject` (the commit). Pushes the saved commit to its branch,
  never forcing, and records evidence of kind `delivered`.
- `tidy`: optional `abandon`. Removes the workspace; refused while the lease is
  held or anything is unsaved.
- `repin`

**Settings:**

| Setting    | Default                | Notes                                                                                                                                               |
| ---------- | ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `lease`    | **refused without it** | the lease that names the folder (`workspace.path`)                                                                                                  |
| `remote`   | **refused without it** | https, ssh or a folder path; one carrying a password or token is refused                                                                            |
| `base`     | **refused without it** | read once, when the first workspace is made                                                                                                         |
| `branch`   | the item's name        | cannot be `base`                                                                                                                                    |
| `pushWhen` | **refused without it** | CEL over `subject`, `item`, `notes`; at least `notes.findings.blocking == 0 && notes.findings.missingVerifiers == 0 && notes.findings.errored == 0` |

**Signing in:** git signs in as the machine running the step does (an SSH key or
a credential helper); no setting takes a credential. `prepare` needs read
access, `push` push access, `save` and `tidy` none. Give the agent's machine a
read-only key.

**In a process:** in the worker's stage, `prepare` after the lease is acquired,
`save` after `work` and again after the checks and repairs, and only then the
release. Delivery is a stage of its own: `push`, with no label so it runs at
serve from what was saved. The evidence ledger requires kind `delivered` from
this behavior for `commit`, so `done` waits for the push of that exact commit.
Run `tidy` when the item is done or rejected. A pull request is an output
(output-http has GitHub and Forgejo settings), not a step.

**On another machine:** give `prepare`, `work`, both saves and `verify` the same
label and `writes: true`, and the job `affinity: true`. If the next run lands
elsewhere, `prepare` restores from the last save when that's certain to be
complete; otherwise it refuses, naming the machine, until a person who knows it
is gone runs `prepare` with the `abandon` id it gave.

**Limits:** never resets, never forces, never rebases; no submodules or LFS;
never reads the workspace's git settings; needs a private folder in the user's
cache (`HOME`/`XDG_CACHE_HOME`); `push` fetches the base with history (slower in
large repositories); on S3 or GCS, run it through `swamp serve`.

**Dependencies:** item, lease, evidence.

### `@swamp/factory/learner-rules` (`learner@1`)

**What it is:** a slot filler that counts how often work a checker or decider
let through went bad later, and proposes what a person should look at. It asks
no AI and changes no rule, setting or prompt.

**Methods** (one behavior per factory, such as `acme-learner`):

- `open`
- `learn`: takes `run` and optionally `days` (90). Saves its proposals as
  `learned-<run>`, and the numbers of each as `proposal-<item>`.
- `repin`
- `show` **[read]**: every proposal so far. Saved as `view-main`.

**Settings:**

| Setting                          | Default                            | Notes                                                                                    |
| -------------------------------- | ---------------------------------- | ---------------------------------------------------------------------------------------- |
| `items`                          | **refused without it**             | What the items' names start with, such as `acme`. It takes in `acme-web-7` too.          |
| `proposals`                      | `tuning`                           | What the names of the proposals' own items start with.                                   |
| `bad`                            | `reverted`, `reopened`, `recurred` | The reports that count as bad.                                                           |
| `minItems`, `minBad`, `minShare` | 20, 3, 0.1                         | It proposes nothing below these. They are guesses: raise them when proposals waste time. |
| `most`                           | 3                                  | Proposals per run.                                                                       |

**In a factory:** run `learn` on a schedule and open an item for each proposal
in a small process of its own, where a person accepts or declines. The README
has that process and the workflow.

**Limits and warnings:**

- Only items whose watch has ended (`settle`) count, so every item needs an
  outcome ledger.
- It knows only what was reported, doesn't say why, and can't tell whether a
  gate is too strict.
- Let no gate open because of what it says.

**Dependencies:** outcome.

---

## WORKFLOWS: `@swamp/factory/workflows` (workflow `@swamp/factory/verify`)

**What it is:** a workflow that runs checkers on an item's current subject side
by side. It can optionally repair and check again, for at most 3 rounds written
out (workflows have no loops). Its last step `result` says
`pass`/`fail`/`attention`.

**Inputs:**

| Input           | Default                      | Notes                                                         |
| --------------- | ---------------------------- | ------------------------------------------------------------- |
| `item`          | required                     |                                                               |
| `kind`          | required                     |                                                               |
| `checkers`      | required                     | Behavior names.                                               |
| `repairWith`    | `""` (nothing is repaired)   | Needs `work` + `state` methods.                               |
| `since`         | `""` (all checkers run)      | The claim's `entered`: a finished check isn't paid for twice. |
| `lease`, `turn` | none (no claim is asked for) | The stage's claim: nothing is repaired once it is lost.       |

**Jobs:**

- `check`: steps `repairer` (state), `look-0`, then `check-<checker>` forEach.
- `round-1..3`: each has `look-N`, `outcome-N`, `repair-N`, `stopped-N`,
  `repaired-N`, `recheck-N-*`.
- `report`: `look`, findings `summary`, evidence `summary`, `result` (findings
  `outcome`).
- Every step has `guard: ${{ false }}` (safe to rerun). Checker steps have
  `allowFailure`.

**What it writes:** both ledgers write their notes at the end, whatever happened
before.

**Example:**

```sh
swamp extension pull @swamp/factory/workflows
swamp workflow run @swamp/factory/verify \
  --input item=acme-42 --input kind=commit \
  --input 'checkers:json=["acme-42-tests","acme-42-security"]'
```

```yaml
- name: verify
  task:
    type: workflow
    workflowIdOrName: "@swamp/factory/verify"
    inputs:
      item: ${{ inputs.item }}
      kind: commit
      checkers: ["${{ inputs.item }}-tests"]
- name: rework
  dependsOn:
    - step: verify
      condition: { type: succeeded }
  # A guard says when to skip.
  guard: ${{ steps.verify.outputs.result.result != 'fail' }}
  task:
    type: behavior
    behavior: ${{ inputs.item }}
    methodName: acme_rework
```

**Limits and warnings:**

- A run that succeeds does not mean the checks passed.
- A `pass` doesn't promise the gate opens.
- A crashed checker leaves its verifier missing. A checker that dies silently
  leaves its old answer standing, so use `verifiedAt`.
- Recovery: `swamp workflow recover @swamp/factory/verify`. An AI check that was
  cut off is paid for twice.
- Upgrade only when no run is cut off.
- A failed repair doesn't fail the run. A usage limit gives `attention`. A bad
  `repairWith` gives `attention` with
  `repairWith names no worker: <name>; nothing was checked`.
- When repair gives up, `why` says what ended it: no attempt left (the worker's
  `exhausted`, and the result stays `fail`), a usage limit (`attention`), or the
  limit of three rounds. At the round limit the last commit has no `repair`
  evidence, since no repair of it was tried.
- On a remote worker, give the step labels and `writes: true`.
- Needs findings 2026.12.24.1.

**Without serve** (how to use them:
[process-and-stages.md](process-and-stages.md)):

- `@swamp/factory/drive`: takes one item through its stages. Inputs `item`,
  `next` (a method ending in `_next`) and `stages` (1 to 8, default 8).
- `@swamp/factory/heal` (from 2026.12.29.2): drives the stuck items by one stage
  each, for cron. Inputs `prefix` (such as `acme-`), `next`, `quiet` (20
  minutes), `most` (10 items) and `minutes` (120, above your longest stage). It
  makes a behavior `healer-<prefix>`, of a type in `lease`.

**Dependencies:** item, lease, findings, evidence.

---
