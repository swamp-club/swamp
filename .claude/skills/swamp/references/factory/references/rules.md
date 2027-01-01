# Rules

Hard-won rules for factories built on the kit. Each one closes a way a factory
went wrong: a false pass, a lost update, a stuck item, or a duplicate action.

## Contents

- Gates and notes
- Approvals
- Settings and grants
- Stages and workflows
- Deciders
- Workers and checks
- Outputs and sources
- Datastores and remote workers
- Writing your own ledger or slot

## Gates and notes

- Leave notes to the ledgers. The item refuses `note` from anything else.
- A gate checks the note exists, is current and has a summary, then the fields
  it needs. A voided or missing note keeps the gate shut.
- Check more than `blocking == 0`: also `missingVerifiers == 0` and
  `errored == 0`, or name each check the stage relies on. The same goes for
  workspace-git's `pushWhen` and a decider rule that answers on clean findings:
  an errored check counts in neither `blocking` nor `missingVerifiers`, so
  without `errored == 0` its commit is pushed, or its item passes. From
  workspace-git 2026.12.27.2, `push` refuses a rule that reads the findings and
  leaves out a count that isn't 0; a workspace keeps the rule it was opened
  with, so change it with `repin`.
- `blocking` counts only findings whose severity is in the findings ledger's
  `blocking` setting (`critical` and `high` by default). A review can say `fail`
  with lower findings while all three counts are 0. To stop on those, add their
  severities to `blocking`, or also require
  `summary.verifiers["<name>"] == "pass"`, which stops on any `fail`.
- Name the outcome a gate needs (`== "yes"`); never `!= "no"`, which lets
  `needs_person` through.
- A person's answer names the version they read: take the subject as the answer
  workflow's input and check it is still the one waiting. Never fill it from the
  item's current version, or a file changed and resent after they read it is
  approved unseen. Let a resend reach the state that waits for the answer, and
  act only on the digest in the approved subject, never on the item's `digest`
  field or the file as it is now.
- Ask for fresh work by `judgedAt` (or `verifiedAt` per check), never by a
  note's `createdAt`.
- Never read a view (`outcome-main`, `has-main`, `view-main`) with
  `data.latest`: it may be another caller's. Read the step's outputs, or the
  version your call returned.
- An empty requirement list has nothing to judge: `judgedAt` stays null, so
  leave the freshness condition out.

## Approvals

- Gate on `note-approval-<kind>` where a person must say yes, never on clean
  checks or a decider's outcome alone. Require `state == "approved"` and
  `!unchecked`.
- Ask, then post the question, then move the item. `advance` and timers stay out
  of the state that waits, and it has a way back.
- An answer is the first step of a run the person starts themselves.
- Keep an app's number in `apps` below `need`, so that one person signs in
  directly, and let the app run nothing but the workflow that answers.

## Settings and grants

- Never put a vault reference (`${{ vault.get(...) }}`) in a ledger's or slot's
  settings. Swamp masks it when the settings are saved, so the kit refuses it.
  Put a secret where each slot takes one: output-http `secrets`; checker-command
  `env` (a variable that is unset or empty is an error); checker-lens a runner
  you made, or `apiKeyEnvVar`; decider-method a behavior you made; worker-agent
  `setup` from what a tool keeps under HOME. Rules, ledgers and source-payload
  take none: serve's webhook signature proves a sender.
- After upgrading from a kit without this check, behaviors with a masked setting
  refuse until `repin`; run the query in the factory README
  (https://github.com/swamp-club/swamp-extensions/blob/main/factory/README.md)
  to find behaviors that hold one, and re-check what they decided.
- Ledgers and slots save their settings at first use. Open them before anything
  else runs them, with the settings from one place.
- `already_open` means the settings differ from what was saved. Stop for a
  person; never `allowFailure` an `open`.
- Changing a slot's settings in a stage stops items already in flight. Repin
  those items, or let them finish on a copy of the old stage.
- Grant people `run` on your workflows, not on the item or its ledgers. Give
  working principals only the working method (`--methods check`,
  `--methods decide`). Keep `open`, `repin`, `break`, delete and create for the
  factory's owner.
- A grant on `acme-*` also covers every ledger named `acme-…-<ledger>`. Grant by
  exact name, or add `--when 'modelType == "<type>"'`.
- Under sign-in, `service:lifecycle-trigger` needs `signal` on the stage
  workflows. With `--steps-require-explicit-grant`, steps of a signal-started
  run act as `service:signal-trigger` and need their own grants.
- Identify people in rules (`overrideWhen`, `acceptWhen`, `breakWhen`) by
  `actor.initiatedBy`, never `actor.id` or `actor.kind`.
- Never name a method argument the same as a setting: swamp fills an argument
  nobody gave from a same-named setting.

## Stages and workflows

- Open what a stage uses in every stage that uses it, and make the work depend
  on every open.
- Choose the next step from the stage's own step outputs. A checker step
  succeeds even when its verdict is `error`.
- Begin every stage with a `claim` and end it with `release`, so that its work
  runs once however it is started (see process-and-stages.md). Give `minutes`
  more than the stage can take.
- Leave `autoContinue` on in every workflow a stage calls. With
  `autoContinue: false`, a run that serve's stop cut off waits for a person, and
  so does every workflow waiting on it.
- Give every step that is safe to repeat a `guard`. A workflow that takes a
  person's answer needs a guard that never skips.
- Every working state has a timer to `needs_attention`, and people can resume
  from it.
- Run a watcher (see process-and-stages.md); it catches lost starts and silent
  skips. Without serve, run `heal` from cron instead.

## Deciders

- Facts a gate depends on come from the item or its ledgers, never from a
  caller's `inputs`: whoever asks first picks the inputs.
- Always ask rule deciders. Skip an AI decider only when its question is already
  answered.
- Nothing turns "couldn't decide" into an outcome. Undecided is `needs_person`.
- Rules over AI: `precedence: true` lets the first decider with an answer
  decide. `ranked` outcomes let a rule cap an AI below it.
- Re-asking an AI can't buy a better answer: the lowest confidence counts.
- Decide again with `advance --input newRound:json=true`, not by age.

## Workers and checks

- Keep the plan outside the worker's workspace, and give it to a lens with
  `documents: [plan]`, which sends the plan's text bound to its version. Before
  checker-lens 2026.12.27.3, a lens couldn't read an `expectedFiles` file
  outside its `workingDir`, so such a review failed; from that version the
  file's text is sent, checked against its digest.
- What a lens reviews can try to steer it, and what it can read it can repeat in
  a finding. Keep secrets out of its `workingDir`, and set `reads: machine` only
  when you trust everybody who can write what it reviews.
- One workspace path per item, held through a lease whose `term` is longer than
  the worker's `budget.minutes` plus 2.
- The worker commits; the agent never does. Its `setupInputs` can't overlap its
  `scope`.
- `repairWith` only where the stage's own checkers cover its whole gate. A later
  stage sends the item back instead.
- Keep the conformance checker in any stage that repairs, so "fixing" a check by
  deleting the test is caught.

## Outputs and sources

- The item's state never waits for an output; outputs catch up.
- Choose `whenUnsure` deliberately: `resend` may duplicate, `person` asks.
- Secrets come from a vault (`${{ vault.get(...) }}`), never inline.
- Treat everything a source marks `untrusted` as the sender's text.

## Datastores and remote workers

- On S3 or GCS, use team mode
  ([../../serve/team-mode.md](../../serve/team-mode.md)), so only serve's leader
  runs intake and outputs; clones writing the datastore directly can deliver
  twice (#6382).
- On S3 or GCS, run long methods (a worker's) through `swamp serve`; without it
  every other write waits.
- On a remote worker: `checker-command` needs an absolute `workingDir`,
  `checker-lens` needs an absolute `workingDir`, `runner.settings` for
  `@swamp/agent-runner` and `documents: [plan]`, and a plan ledger with a `file`
  refuses `write`. What a remote step saves is by `unknown`, so let people act
  through serve.

## Writing your own ledger or slot

- A method that reads, merges and saves must not be `kind: "read"`: reads run
  without the behavior's lock, so concurrent calls lose updates.
- Pass the kit's contract suite for what you build (`ledger@1`, `source@1`,
  `workspace@1`, `worker@1` and, if it repairs, `repair@1`, `checker@1`,
  `decider@1`, `output@1`, `learner@1`).
- List your ledger's type in the item's `noteSources`; reserved names are
  refused.
