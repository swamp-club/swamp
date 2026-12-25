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
# optional, for intake from a webhook and posting status:
swamp extension pull @swamp/factory/source-payload
swamp extension pull @swamp/factory/output-http
```

| State          | Stage does                                                                          | Gate out                                   |
| -------------- | ----------------------------------------------------------------------------------- | ------------------------------------------ |
| planning       | open the plan ledger; write the plan (`plan.write`, file outside any workspace)     | plan exists                                |
| reviewing_plan | open lens checkers with `expectedFiles: { plan: … }`; verify kind `plan`            | plan note clean                            |
| approving      | a person approves (your own approval ledger in `noteSources`, or a signal)          | approval note                              |
| implementing   | acquire the lease; `worker.work` with the approved plan                             | commit evidence current                    |
| verifying      | open `tests`/`lint` checkers; verify kind `commit` with `repairWith: <item>-worker` | commit note clean, by name                 |
| conforming     | a lens checks the commit against the plan (`expectedFiles`)                         | commit note fully clean, evidence complete |
| done           | release the lease                                                                   | —                                          |

- The worker needs a held lease, an approved plan, `scope`, `budget` and the
  agent's sandbox. Its `budget` counts every attempt, repairs included.
- Repair only in `verifying`; `conforming` sends the item back.
- Making the workspace (the clone the worker leases) and opening a PR are your
  own steps for now.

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

| Part                              | Role                                                                                                                                                                                              |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| serve webhook route               | verifies the sender (HMAC, token, OIDC)                                                                                                                                                           |
| source-payload                    | maps the payload to events by CEL (`eventId`, `signalId`, `status`), dedupes, correlates within `window`, opens or reopens items                                                                  |
| signals                           | per item: events, signals, firing or resolved; the `event` subject                                                                                                                                |
| decider-rules plus decider-method | `precedence: true`: rules decide when they can (an active incident means attach); the AI (any classifier behind decider-method) decides the rest; `ranked` outcomes let a label rule cap priority |
| decision                          | the gate reads `outcomes`; `needs_person` waits for an override                                                                                                                                   |
| outputs plus output-http          | one chat message per incident: posted, then edited as state changes; mentions off; the webhook from a vault                                                                                       |

- Gate resolution on `summary.allResolved` from the signals note, never on an AI
  answer.
- Ask the AI about the item, not the event: a new event voids decisions about
  `event`.
- On S3 or GCS, run a single serve for intake and delivery.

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

| State           | Stage does                                                                                         | Gate out                                  |
| --------------- | -------------------------------------------------------------------------------------------------- | ----------------------------------------- |
| checking        | open everything; `advance` the request to make its subject (`digest` = the file's SHA-256); verify | the subject's findings and evidence clean |
| deciding        | ask decider-rules `review` from fields and findings, never caller inputs                           | `review` is `not_needed` or `needed`      |
| approving       | none: a person runs an answer workflow that overrides and moves the item                           | `review` is `approved` or `rejected`      |
| needs_attention | none: a person fixes the request, sets the new digest and resumes to `checking`                    | —                                         |
| done, rejected  | —                                                                                                  | —                                         |

- People answer through `override`, with an `overrideWhen` on
  `actor.initiatedBy`, so they must be signed in to serve.
- A decider routes work; it never approves for a person.
- Every workflow of this recipe, tested end to end, is in
  [example-change-review.md](example-change-review.md).
