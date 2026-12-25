# Process and stages

How to write the factory's process (a lifecycle on the item) and the stage
workflows that do each state's work.

## Contents

- The process
- Gates
- Stages
- Asking a decider
- Guards and crashes
- The watcher
- Checking the process with `process@1`

## The process

The process is your own extension: a lifecycle attached to
`@swamp/factory/item`, selected by a name prefix, plus a method per transition.
Put it in two files under `extensions/models/`. Lifecycle keys (`initial`,
`final`, timers, triggers, `limit`) are described in
[../../behavior/lifecycles.md](../../behavior/lifecycles.md) and
[../../behavior/lifecycle-timers-triggers.md](../../behavior/lifecycle-timers-triggers.md).

```ts
// extensions/models/acme_process.ts
const states = [
  "new",
  "planning",
  "approving",
  "building",
  "needs_attention",
  "done",
];

// States where the factory does work that can get stuck. A state that only
// waits for a person ("approving") is not one.
export const workingStates = ["planning", "building"];

// Ledgers and people call these in any state; swamp refuses methods the
// lifecycle doesn't name.
const housekeeping = Object.fromEntries(
  ["note", "link", "set_field", "advance"].map((m) => [m, { from: states }]),
);

const note = 'self.data["note-findings-plan"]';
const summary = `${note}.attributes.summary`;
const planIsClean = [
  `${note} != null`,
  `${note}.attributes.current`,
  `"summary" in ${note}.attributes`,
  `${summary}.blocking == 0`,
  `${summary}.missingVerifiers == 0`,
  `${summary}.errored == 0`,
].join(" && ");
const needsCleanPlan = {
  when: "${{ " + planIsClean + " }}",
  message: "The plan needs clean checks.",
};

export const extension = {
  type: "@swamp/factory/item",
  select: { name: "acme-*" },
  lifecycle: {
    states,
    final: ["done"],
    transitions: {
      ...housekeeping,
      open: { from: ["new"], to: "planning" },
      acme_planned: {
        from: ["planning"],
        to: "approving",
        requires: needsCleanPlan,
      },
      acme_approve: {
        from: ["approving"],
        to: "building",
        requires: needsCleanPlan,
      },
      acme_ship: { from: ["building"], to: "done" },
      // A failed stage passes its own state; timers pass nothing.
      acme_stalled: {
        from: workingStates,
        to: "needs_attention",
        requires: {
          when: '${{ !("state" in args) || args.state == lifecycle.state }}',
        },
      },
      acme_resume: { from: ["needs_attention"], to: "planning" },
    },
    timers: workingStates.map((state) => ({
      in: state,
      after: "2h",
      run: "acme_stalled",
    })),
  },
};
```

```ts
// extensions/models/acme_stages.ts
import { z } from "npm:zod@4.6.7";

interface StageContext {
  definition: { name: string };
  lifecycle?: { state: string };
}

const stage = (description: string) => ({
  description,
  arguments: z.object({ state: z.string().optional() }),
  execute: (_args: unknown, context: StageContext) => {
    if (!context.lifecycle) {
      throw new Error(`No process applies to "${context.definition.name}"`);
    }
    return Promise.resolve({ dataHandles: [] });
  },
});

export const extension = {
  type: "@swamp/factory/item",
  methods: [{
    acme_planned: stage("The plan is ready to approve"),
    acme_approve: stage("A person approves the plan"),
    acme_ship: stage("It is out"),
    acme_stalled: stage("A stage failed or went quiet"),
    acme_resume: stage("A person looked at it"),
  }],
};
```

Rules for the process:

- Select items by a name prefix (`select: { name: "acme-*" }`), never by tags.
- Start stage methods with the factory's name (`acme_…`).
- Declare the housekeeping methods (`note`, `link`, `set_field`, `advance`) in
  every state.
- Give every working state a timer that runs `<factory>_stalled` into
  `needs_attention`. Keep `needs_attention` non-final, and list it in each
  `limit`'s `resetOn` so people can resume. No automatic move (a timer, a
  trigger, a workflow called from intake) may leave `needs_attention`: only a
  person's resume does, or a flapping item takes itself away from the person.
- Add a `<factory>_resume` from `needs_attention`.

## Gates

A gate is a `requires.when` on a transition that reads notes on the item. A note
is `self.data["note-<ledger>-<subject kind>"]`.

- Check that a note exists, is current and has a summary:
  `N != null && N.attributes.current && "summary" in N.attributes`. Use
  `!= null` and `in`; `has()` doesn't work on `self.data["..."]`.
- Checks: require `blocking == 0`, `missingVerifiers == 0` and `errored == 0`.
  An earlier stage that only ran some checks asks for them by name instead:
  `summary.blocking == 0 && summary.verifiers["tests"] == "pass"` (leave
  `errored` out).
- Evidence: `size(E.attributes.summary.missing) == 0`, with
  `E = self.data["note-evidence-commit"]`.
- Decisions: name the outcome, never negate it:
  `"safe" in D.outcomes && D.outcomes["safe"] == "yes"` with
  `D = self.data["note-decision-plan"].attributes.summary`. Never `!= "no"`.
- Fresh work: compare when it was judged, never `createdAt`:
  `N.judgedAt != null && (lifecycle.since == null || N.judgedAt > lifecycle.since)`.
  Don't ask how old a decision is; use `advance` with `newRound` to decide
  again.

## Stages

A stage is a workflow that does one state's work. The item's lifecycle starts it
with a signal when the item enters the state.

On the item's lifecycle:

```ts
triggers: [{
  on: { transition: { to: "planning" } },
  signal: {
    workflow: "acme-planning",
    key: "stage",
    scope: "${{ self.name }}",
    payload: { item: "${{ self.name }}" },
  },
}],
```

In the stage workflow:

```yaml
trigger:
  signal:
    key: stage
    scope: item
```

Give the trigger no `inputs`: swamp fills the scope input (`item`) from the
signal, and refuses a trigger that maps it.

Inside every stage:

1. **Open what the stage uses**, in every stage that uses it, with the same
   settings each time (generate them from one place). If an `open` answers
   `already_open`, stop; never give an `open` step `allowFailure`.

   ```yaml
   - name: open-tests
     task:
       type: behavior
       behaviorType: "@swamp/factory/checker-command"
       behaviorName: ${{ inputs.item }}-tests
       methodName: open
       globalArgs: { verifier: tests, command: ["deno", "test"] }
   ```

2. **Make work depend on every open**
   (`dependsOn: [{ step: open-tests, condition: { type: succeeded } }, …]`).
3. **Make the subject, then do the work.** A stage whose state follows `open`
   makes the version it checks itself: `advance` on the item with the subject's
   `kind` and a `digest` of what is checked (a commit SHA, a file's SHA-256).
   Then write the plan, run the worker or deliver an output.
4. **Run `@swamp/factory/verify`** with the item, the subject kind and the
   checkers the stage relies on.
5. **Choose the next step from the stage's own step outputs** (verify's
   `result`, a ledger's `outcome`), never from re-reading a note the stage just
   caused, and never from a step's success alone: a checker step succeeds even
   when its verdict is `error`.
6. **Move the item** with your stage method. The gate (`requires`) is the real
   check.
7. **Report a failed run** with a second job that runs only when the stage job
   fails, and moves the item to `needs_attention`:

   ```yaml
   - name: failed
     dependsOn: [{ job: stage, condition: { type: failed } }]
     steps:
       - name: stalled
         guard: ${{ data.lifecycleState(inputs.item) != 'planning' }}
         task:
           type: behavior
           behavior: ${{ inputs.item }}
           methodName: acme_stalled
           inputs: { state: planning }
   ```

A complete, tested factory with every stage is in
[example-change-review.md](example-change-review.md).

## Asking a decider

Ask only when the question has no answer yet. Read the answer afterwards from
the step's outputs:

```yaml
- name: asked
  task:
    type: behavior
    behavior: ${{ inputs.item }}-decision
    methodName: outcome
    inputs:
      question: safe_to_automate
      subject: ${{ inputs.subject }}
- name: ask
  dependsOn:
    - step: asked
      condition: { type: succeeded }
  # Skipped when somebody answered already.
  guard: ${{ steps.asked.outputs.source != 'none' }}
  task:
    type: behavior
    behavior: ${{ inputs.item }}-rules
    methodName: decide
    inputs:
      question: safe_to_automate
      subject: ${{ inputs.subject }}
- name: read
  dependsOn:
    - step: ask
      condition:
        type: or
        conditions: [{ type: succeeded }, { type: skipped }]
  task:
    type: behavior
    behavior: ${{ inputs.item }}-decision
    methodName: outcome
    inputs:
      question: safe_to_automate
      subject: ${{ inputs.subject }}
```

With several questions in one stage, prefix the step names (`route-asked`,
`priority-asked`) and read them as `steps['route-asked'].outputs.source`: a name
with a hyphen needs the bracket form.

`outcome` gives `outcome`, `why`, `source` (`decider`, `override`, or `none`
while open), `by`, `blockers` and `attempts`.

- Always ask rule deciders (they're free). Skip only AI deciders that have
  already answered.
- Read the answer from the step's outputs, never `data.latest` of
  `outcome-main`: the latest view may be another caller's.
- Ask about something a repeat event doesn't replace; a new event voids
  decisions about the `event` subject.

## Guards and crashes

- Give every step that is safe to repeat a `guard`, so swamp continues the run
  after a crash. In a stage, the guard skips the step once the item has left the
  stage's state: `${{ data.lifecycleState(inputs.item) != 'planning' }}`. A
  workflow that takes a person's answer needs a guard that never skips.
- A crash inside a transition leaves `lifecycle_transition_lost`. A person fixes
  it: `swamp behavior lifecycle set <item> <state>`.

## The watcher

The kit has no watcher yet; add a scheduled workflow of your own (for example
every 5 minutes) that, for each item:

- in a working state with no stage run since it entered, and older than 20
  minutes (serve resends lost signals for 15), sends the stage's signal again,
  with the trigger's `key` (`stage` above) and the item as scope;
- whose last stage run succeeded while the item stayed in the same state with
  the same `since` (a silent skip), sends the signal once, then tells a person;
- with a lost transition, a failed stage that didn't move it, or a refused
  start, tells a person and changes nothing.

The watcher signs in as its own user, with `signal` on the stage workflows. A
35-line one is in [example-change-review.md](example-change-review.md).

Stop and alert if run history can't be read: no runs must never look like every
item being lost. Read only recent runs. A stage waiting for a person is healthy.

## Checking the process with `process@1`

Run `assertProcessConformance` against your process, with
`{ lifecycle, workingStates, nonWorkingStages }` and your prefix.
`nonWorkingStages` lists states whose trigger signals a workflow without the
item doing work there, such as states that only signal `outputs`. It isn't in a
published extension yet; [example-change-review.md](example-change-review.md)
says which files to copy and shows the test. It checks the rules above by
matching conditions as text, so write gates in the forms shown here.
