# The Issue Factory

For whoever changes how swamp issues are worked. To work on an issue, use the
`issue-lifecycle` skill. `README.md` beside this file is mostly about the older
model.

A person drives the factory through an agent. Nothing starts by itself.

## How It Fits Together

| Layer             | Where                                     | What it decides                                                                |
| ----------------- | ----------------------------------------- | ------------------------------------------------------------------------------ |
| The kit           | `@swamp/factory/item`, `plan`, `findings` | How an item, a plan and a list of findings are kept. Published, pinned here    |
| The process       | `issue_factory_process.ts`                | The phases, which step runs from which phase and where it leads, and the gates |
| The steps         | `issue_factory_methods.ts`                | What each of the 26 steps does, its inputs, and the records it writes          |
| Shared code       | `_lib/`                                   | The Lab, GitHub, linked issues, `watch_pr` and the schemas                     |
| The skill         | `.claude/skills/issue-lifecycle/`         | What the agent does between steps, and where it stops to ask a person          |
| The agent's rules | `agent-constraints/`                      | How this repository triages, plans, reviews, builds and verifies               |

The process and the steps both extend `@swamp/factory/item`, and only for items
named `issue-*`. Every step has the prefix `swamp_` there: `approve` in the code
is `swamp_approve` on the command line. Besides the 26 steps there is `review`,
which only shows a plan.

The older model, `@swamp/issue-lifecycle`, uses the same `_lib/`. A change there
changes both. `_lib/factory_kit/` is a copy of the kit's process check, used
only by a test.

## One Issue at Run Time

`swamp_start` on `issue-42` makes three behaviors:

- **`issue-42`**, the item. Its phase is `state` in the record `_lifecycle`. Its
  other records are the list `records` in `issue_factory_methods.ts`, such as
  `swampPlan` and `swampPullRequest`.
- **`issue-42-plan`**, the ledger that keeps each version of the plan.
- **`issue-42-findings`**, the ledger that keeps the findings of both reviews:
  the plan's (`adversarial`) and the code's (`conformance`).

The ledgers report back to the item as notes, such as `note-findings-plan`. The
gates read those notes and the item's own records. The plan and the code to be
reviewed are each a subject with a digest, so a review of an old plan or another
commit opens no gate.

A step works in this order: check, write its own records, tell the Lab, write to
a ledger. If it fails, swamp takes back the step's own records and the phase,
but not what went to a ledger or to the Lab. That is why the ledger comes last
and why every step must be safe to run again. The few steps with
`keepsItsRecord` are not taken back.

## Where a Change Goes

Run the tests named here while you work, and all of them before a review.

| To change                            | Edit                                                                             | Tests to update                                                                     |
| ------------------------------------ | -------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| What a step does, or its inputs      | The step in `issue_factory_methods.ts`; its schema is often in `_lib/schemas.ts` | The scenarios in `issue_factory_e2e/gates.ts`. For inputs, the skill's examples too |
| When a step is allowed               | `steps` (phases) or `gates` (conditions) in `issue_factory_process.ts`           | `issue_factory_process_test.ts`, a scenario, and a removal                          |
| What the agent does or asks          | The skill                                                                        | `issue_factory_skill_test.ts`, if commands or records change                        |
| What a good plan, review or check is | The file in `agent-constraints/`                                                 | None. `verification-conventions.md` has commands, so run the skill test             |
| What blocks a review                 | `findingsSettings` in `issue_factory_methods.ts`                                 | The scenarios. Read "The ledger behind a stage" first                               |
| What the Lab is told                 | `tell` in the step                                                               | The scenarios compare every call to the Lab                                         |

### A new rule

A "must" goes in the process, never only in the skill. An agent can skip a
sentence, but not a gate.

1. Add the condition to `rules` and use it in `gates`, with a message that names
   the step to run next.
2. If the rule depends on the step's input or on the clock, it cannot be a gate.
   Put it at the start of the step, as the wait after `link_pr` does.
3. Add a check that the step is refused with the rule in place. If the older
   model has the rule too, it goes in `scenarios`, which run on both. A rule of
   the factory alone goes in `direct`, with a `write` that does nothing.
4. Add the rule to `removals` in `gates.ts`. That test takes the rule out and
   fails if the check in `noticedBy` does not notice.

### The ledger behind a stage

The plan goes through `savePlan`, and the two reviews through `recordPlanReview`
and `recordCodeReview`. To use another ledger, change that function, open the
ledger in `begin`, and point the gate at its note. Pin the new extension.

Settings are given to a ledger when it is opened. A change to `planSettings` or
`findingsSettings` therefore reaches new issues only, and `swamp_start` on an
open issue leaves them as they are. The findings ledger's own `repin` changes
them for one issue.

### A new stage

1. Add the phase to `states` and its steps to `steps`. Add it to `start` if an
   issue may go back to triage from there, and to `linkable` if an issue may be
   linked there.
2. Add the steps, and a record in `records` if they keep something.
3. Add the phase to `Phase` and `TRANSITIONS` in `_lib/schemas.ts`, and to
   `upstreamStatusForPhase` in `_lib/issue_status.ts`, which says what status
   the Lab shows.
4. Add a row to the table under "Resuming a Session" in the skill, and a
   reference file if the stage needs guidance.
5. Update the tests in the table above, and write the exception for a step of
   its own (see below).

Open issues use the new process from their next step on. Do not rename or remove
a phase while an issue is in it.

## As Long as the Older Model Is Here

Issues that began on `@swamp/issue-lifecycle` are finished there. It can be
removed when none of them is open, and not before.

Until then the tests hold both to the same phases, inputs, refusals and calls to
the Lab, so a deliberate change to the factory alone makes them fail. Either
make the same change in `issue_lifecycle.ts`, or write the one exception into
the tests:

- **A gate of its own:** add the step to the expected list in "every method that
  is gated today has a gate", and its records in "every gate reads the records
  it is about". Both are in `issue_factory_process_test.ts`.
- **A step of its own:** leave it out of four comparisons in
  `issue_factory_process_test.ts` (the methods, what is undone, the phases they
  lead to, the arguments), and expect it in "an issue on the older lifecycle can
  be finished there" in `issue_factory_skill_test.ts`. The `scenarios` run on
  both, so they cannot use it.
- **Another entry in the Lab:** override `newCalls` in the class `Today` in
  `harness.ts`, so that it puts the new words where the older model has the old
  ones. All comparisons go through it.

Do not loosen the comparison as a whole. Write the exception before you trust
anything else: the comparison of an issue stops at the first difference, so "a
test notices when a rule is gone" also fails for rules you did not touch.

When the older model is removed, the comparing tests need their expected values
written out, because they now take them from it.

## The Kit's Versions

`upstream_extensions.json` pins the three extensions. `swamp extension install`
brings a checkout to those versions, and the skill runs it by itself. It is
needed once per checkout and again after each change of the pins.

To take a new version: `swamp extension pull @swamp/factory/<name>`, commit the
list, and run the on-demand tests, which use the pinned versions. A checkout
that has not installed the new version still works on its old one, with a
warning. So never let a step depend on a new version without saying so to the
team.

## The Tests

- **Process:** `issue_factory_process_test.ts`. Phases, steps, inputs and gates
  against the older model, and the kit's own process check. Seconds.
- **Skill:** `issue_factory_skill_test.ts`. Every command, input, record and
  phase in the skill against the code. Seconds.
- **On demand:** `issue_factory_e2e/`. Both lifecycles side by side in scratch
  repositories, on the pinned kit. `verify-build` does not run them, so run them
  for every change here. About three minutes and most of a machine.

```
deno run test extensions/models/
deno run -A extensions/models/issue_factory_e2e/run.ts
```

Try a step only through the on-demand harness. A `swamp_start` in a scratch
repository uses your sign-in and writes to the real issue of that number. The
harness has a fake Lab, its copy of the code can call only this machine, and it
stops when a file may find the real Lab in a new way. If that happens for a good
reason, add the way to `WAYS_TO_THE_LAB` in `harness.ts` with its fake.
