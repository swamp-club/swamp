# Recipes

Three factories built from the kit: what to pull, the states, and what each
stage does. Settings are in catalog.md; process and stage patterns are in
process-and-stages.md.

## Contents

- Software factory: an issue becomes merged code
- Lights-off alert triage: an alert becomes a tracked incident
- Change review: a request is checked and decided

## Software factory

An issue comes in, a plan is written and reviewed, an agent implements it,
checks run (with repair), and it ships.

Pull:

```sh
swamp extension pull @swamp/factory/item
swamp extension pull @swamp/factory/plan
swamp extension pull @swamp/factory/findings
swamp extension pull @swamp/factory/evidence
swamp extension pull @swamp/factory/checker-command
swamp extension pull @swamp/factory/checker-lens
swamp extension pull @swamp/factory/lease
swamp extension pull @swamp/factory/worker-agent
swamp extension pull @swamp/factory/workflows
swamp extension pull @swamp/factory/approval
swamp extension pull @swamp/factory/workspace-git
# optional, for intake from a webhook, and posting status or asking in a chat:
swamp extension pull @swamp/factory/source-payload
swamp extension pull @swamp/factory/output-http
```

| State          | Stage does                                                                                                                                                                                                                                                                                                                                               | Gate out                                                  |
| -------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------- |
| planning       | open the plan ledger; write the plan (`plan.write`, file outside any workspace)                                                                                                                                                                                                                                                                          | plan exists                                               |
| reviewing_plan | open lens checkers with `documents: [plan]` (the plan's text, bound to its version); verify kind `plan`; then the approval ledger's `ask`, `outputs` if a chat asks, and the move                                                                                                                                                                        | plan note clean, approval asked for                       |
| approving      | a person answers through `acme-answer`; the stage itself only looks for an answer that moved nothing ([approvals.md](approvals.md))                                                                                                                                                                                                                      | `note-approval-plan` says `approved`, and not `unchecked` |
| building       | one stage, on the worker's label with `affinity: true`: acquire the lease; workspace `prepare`; `worker.work`; workspace `save`; verify kind `commit` with the `tests`/`lint` checkers and `repairWith: <item>-worker`; a lens checks the commit against the plan (`documents: [plan]`); workspace `save` again; release the lease, also after a failure | commit note fully clean, by name                          |
| delivering     | workspace `push` (no label: runs at serve, from what was saved)                                                                                                                                                                                                                                                                                          | evidence `delivered` for the commit, evidence complete    |
| done           | workspace `tidy`, with the building stage's label and `writes: true` (it runs where the clone is); a PR, if you want one, is an output-http object                                                                                                                                                                                                       | —                                                         |
| rejected       | final: a person rejected the plan; workspace `tidy` the same way, if a clone was made                                                                                                                                                                                                                                                                    | —                                                         |

- Keep the work, the checks, the conformance review and the release in one
  stage, as the worker README's stage does: the lease's `turn` stays in that
  run, and `affinity` keeps every step on the machine that holds the workspace.
- The worker needs a held lease, an approved plan, `scope`, `budget` and the
  agent's sandbox. Its `budget` counts every attempt, repairs included.
- On a remote worker, the conformance lens runs in that stage too (checker-lens
  2026.12.27.1 or later): give it an absolute `workingDir`, `runner.settings`
  for `@swamp/agent-runner`, and `documents: [plan]`. The worker README's "On
  another machine" has the step to copy.
- `approving` only waits, and `done` starts only `tidy`: list both in
  `nonWorkingStages` for `process@1`.
- This recipe uses the approval ledger, since a person must say yes to every
  plan: it keeps their own answer, which serve checked. Let the worker's
  `approvedWhen` ask for it too:
  `notes.approval.state == "approved" && !notes.approval.unchecked`.
- Workflow names refuse underscores: name a stage's workflow with hyphens
  (`acme-reviewing-plan` for `reviewing_plan`).
- To change the plan after `needs_attention`, `write` the plan again (a new
  version), then resume; the person approves that version.
- `workspace-git` makes the item's clone on whichever machine runs the step and
  gets the commit off it: `save` into swamp, then `push` from serve. Give the
  worker's machine only a read-only key. Its README has the stage steps, the
  evidence settings, and the pull request settings for GitHub and Forgejo.

## Lights-off alert triage

Alerts arrive by webhook, become incidents, rules and an AI decide what to do,
and a chat message tracks each incident. No person unless a decider can't
decide.

Pull:

```sh
swamp extension pull @swamp/factory/item
swamp extension pull @swamp/factory/signals
swamp extension pull @swamp/factory/source-payload
swamp extension pull @swamp/factory/decision
swamp extension pull @swamp/factory/decider-rules
swamp extension pull @swamp/factory/decider-method
swamp extension pull @swamp/factory/outputs
swamp extension pull @swamp/factory/output-http
```

| Part                              | Role                                                                                                                                                                                                      |
| --------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| serve webhook route               | verifies the sender (HMAC, token, OIDC)                                                                                                                                                                   |
| source-payload                    | maps the payload to events by CEL (`eventId`, `signalId`, `status`), dedupes, joins events of one signal (and of several with `correlateBy`) within `windowMinutes`, and opens an item for a new incident |
| signals                           | per item: events, signals, firing or resolved; the `event` subject. It never moves the item                                                                                                               |
| decider-rules plus decider-method | `precedence: true`: rules decide when they can; the AI (any classifier behind decider-method) decides the rest; `ranked` outcomes let a label rule cap priority                                           |
| decision                          | the gate reads `outcomes`; `needs_person` waits for an override                                                                                                                                           |
| outputs plus output-http          | one chat message per incident: posted, then edited as state changes; mentions off; the webhook in output-http `secrets`                                                                                   |

| State           | Stage does                                                                                                         | Gate out                                                                     |
| --------------- | ------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------- |
| triaging        | copy the alert's labels into fields; `advance` an `incident` subject; ask the deciders; then run the move workflow | `route` is `incident` with a named priority (active), or `ignore` (ignored)  |
| waiting         | none: a person overrides                                                                                           | the same gates as triaging                                                   |
| active, ignored | none: the move workflow resolves when every signal is resolved                                                     | `summary.allResolved` (resolved)                                             |
| resolved        | none: the move workflow reopens on a new firing; a timer closes it                                                 | not `allResolved` (back to triaging, with a `limit` for flapping); the timer |
| needs_attention | none: a person resumes                                                                                             | —                                                                            |
| closed          | —                                                                                                                  | —                                                                            |

- **Ask about the item, not the event.** An item that signals opened has empty
  `fields`, and a decider sees only notes about the subject it is asked about.
  So the stage first copies what the rules need from the signals note
  (`set_field` with
  `notes["note-signals-event"].summary.untrusted.fields.labels`), then makes a
  subject of its own with `advance` (kind `incident`, digest the item's name),
  and asks about that. A new event voids decisions about `event`; it never
  touches `incident`.
- **Resolve and reopen:** the signals ledger never moves the item. Add a small
  workflow that reads `summary` and runs `<prefix>_resolve` or `<prefix>_reopen`
  (each only when its state allows it), and call it after intake's `record` and
  at the end of triage, since an alert can resolve while it is being triaged.
- **Flapping:** put a `limit` on reopen
  (`{ times: 3, then: "needs_attention", resetOn: ["needs_attention"] }`). No
  automatic move may leave `needs_attention`, so resolve must not run from it.
- **When it is over:** a timer from `resolved` to `closed` longer than the
  source's `windowMinutes`; after that a new firing opens a new item.
- Gate resolution on `summary.allResolved` from the signals note, never on an AI
  answer.
- The output's trigger signals the `outputs` workflow from states that aren't
  working ones; list those in `nonWorkingStages` for `process@1`.
- On S3 or GCS, use team mode
  ([../../serve/team-mode.md](../../serve/team-mode.md)) for intake and
  delivery.

## Change review

A request (a config change, an access request, a compliance check) is checked by
commands and an AI lens, decided by rules, and approved by a person when the
rules say so.

Pull:

```sh
swamp extension pull @swamp/factory/item
swamp extension pull @swamp/factory/findings
swamp extension pull @swamp/factory/evidence
swamp extension pull @swamp/factory/checker-command
swamp extension pull @swamp/factory/checker-lens
swamp extension pull @swamp/factory/decision
swamp extension pull @swamp/factory/decider-rules
swamp extension pull @swamp/factory/workflows
```

One question, `review`, carries the whole decision: the rules answer
`not_needed` or `needed`, and a person replaces `needed` with `approved` or
`rejected` through `override`. A decision question needs at least one decider,
so a question for a person alone is refused.

This recipe keeps the decision ledger on purpose: the rules decide first, and a
person is needed only where they say so. What the gate reads is the outcome of a
question, which a person replaced. It isn't an approval that counts people or
keeps the author out, and `process@1` checks no approvals here. Where a person
must always say yes, or two must, use the approval ledger
([approvals.md](approvals.md)).

| State           | Stage does                                                                                         | Gate out                                  |
| --------------- | -------------------------------------------------------------------------------------------------- | ----------------------------------------- |
| checking        | open everything; `advance` the request to make its subject (`digest` = the file's SHA-256); verify | the subject's findings and evidence clean |
| deciding        | ask decider-rules `review` from fields and findings, never caller inputs                           | `review` is `not_needed` or `needed`      |
| approving       | none: a person runs an answer workflow that overrides and moves the item                           | `review` is `approved` or `rejected`      |
| needs_attention | none: a person fixes the request and resends it, which resumes to `checking`                       | —                                         |
| done, rejected  | —                                                                                                  | —                                         |

- People answer through `override`, with an `overrideWhen` on
  `actor.initiatedBy`, so they must be signed in to serve. Also allow only the
  first answer, with `(current == "needed" || current == outcome)`: two people
  can answer at once.
- A decider routes work; it never approves for a person.
- Every workflow of this recipe, tested end to end, is in
  [example-change-review.md](example-change-review.md).
