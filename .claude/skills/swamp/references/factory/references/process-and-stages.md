# Process and stages

How to write the factory's process (a lifecycle on the item) and the stage
workflows that do each state's work.

## Contents

- The process
- Gates
- Stages
- One run per stage
- Running without serve
- Healing stuck items
- An item that lost a move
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

// The states where the factory itself does something that can get stuck.
export const workingStates = ["planning", "building"];
// "approving" waits for a person, however long that takes. Its stage only looks
// whether the answer is there.
export const nonWorkingStages = ["approving"];

// The item methods ledgers and people use in any state. Swamp refuses a method
// your lifecycle does not name, and `from: "*"` leaves out the final states.
const housekeeping = {
  ...Object.fromEntries(
    ["note", "link", "set_field"].map((m) => [m, { from: states }]),
  ),
  // The plan cannot change while somebody is asked about it.
  advance: { from: states.filter((state) => state !== "approving") },
};

// A note counts only if it is there, about the current subject and finished.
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

// What people said about the plan, from the approval ledger.
const answer = 'self.data["note-approval-plan"]';
const answered = `${answer}.attributes.summary`;
const planIsAsked = [
  `${answer} != null`,
  `${answer}.attributes.current`,
  `"summary" in ${answer}.attributes`,
].join(" && ");

// No server checked who answered when it is `unchecked`.
const planIsApproved = [
  planIsAsked,
  `${answered}.state == "approved"`,
  `!${answered}.unchecked`,
].join(" && ");

const requires = (message: string, ...all: string[]) => ({
  requires: { when: "${{ " + all.join(" && ") + " }}", message },
});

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
        // A version that was rejected is not asked about twice.
        ...requires(
          "The plan needs clean checks, and approvals that were asked for.",
          planIsClean,
          planIsAsked,
          `${answered}.state in ["waiting", "approved"]`,
        ),
      },
      // The checks count again: one may have found something since.
      acme_approve: {
        from: ["approving"],
        to: "building",
        ...requires(
          "The plan needs clean checks and its approvals.",
          planIsClean,
          planIsApproved,
        ),
      },
      acme_reject: {
        from: ["approving"],
        to: "planning",
        ...requires(
          "Nobody rejected the plan.",
          planIsAsked,
          `${answered}.state == "rejected"`,
        ),
      },
      // The way back for a plan that has to change while people are asked.
      acme_replan: { from: ["approving"], to: "planning" },
      acme_ship: { from: ["building"], to: "done" },
      // A failed stage passes its own state, so it cannot stall an item that
      // has moved on. `drive` passes since when the item was in the state whose
      // timer it saw. The timers of swamp serve pass nothing: it checks itself.
      acme_stalled: {
        from: workingStates,
        to: "needs_attention",
        requires: {
          when: "${{ " + [
            '(!("state" in args) || args.state == lifecycle.state)',
            '(!("since" in args) || args.since == lifecycle.since)',
          ].join(" && ") + " }}",
        },
      },
      acme_resume: { from: ["needs_attention"], to: "planning" },
    },
    timers: workingStates.map((state) => ({
      in: state,
      after: "2h",
      run: "acme_stalled",
    })),
    // The workflow of each stage, which swamp serve starts by itself and
    // `@swamp/factory/drive` starts without a server.
    triggers: [...workingStates, ...nonWorkingStages].map((state) => ({
      on: { transition: { to: state } },
      signal: {
        workflow: `acme-${state}`,
        key: "stage",
        scope: "${{ self.name }}",
        payload: { item: "${{ self.name }}", id: "${{ self.id }}" },
      },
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
  arguments: z.object({
    state: z.string().optional(),
    since: z.string().optional(),
  }),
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
    acme_approve: stage("The plan has its approvals"),
    acme_reject: stage("Somebody rejected the plan"),
    acme_replan: stage("The plan has to change before anybody answers"),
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
  every state, final ones included. Only a state that waits on the approval
  ledger leaves `advance` out, so nobody is asked about a version that has
  changed since.
- Where a person decides, gate on the approval ledger's note, as `acme_approve`
  does. Clean checks alone let anybody who may run the method through, and
  `process@1` checks approvals only in a process that reads an approval note.
  How people are asked and answer: [approvals.md](approvals.md).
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
- Approvals: `A.attributes.summary.state == "approved"` and
  `!A.attributes.summary.unchecked`, with `A = self.data["note-approval-plan"]`.
  Write the note's name out in full: `process@1` doesn't see one that is put
  together.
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

The process above has these triggers: one for each state with a stage. In the
stage workflow:

```yaml
trigger:
  signal:
    key: stage
    scope: item
```

Give the trigger no `inputs`: swamp fills the scope input (`item`) from the
signal, and refuses a trigger that maps it.

Inside every stage, after its `claim` (see One run per stage):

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
7. **Report a failed run** in the stage's last steps, which move the item to
   `needs_attention` and give the claim back.

A complete, tested factory with every stage is in
[example-change-review.md](example-change-review.md).

## One run per stage

Serve, `drive`, cron and a person can all start a stage, two of them at the same
moment. A guard on the item's state doesn't stop the second: it looked before
the first was done. So every stage claims its turn first, on a lease of its own
named after the item and the state (`lease-<item>-stage-<state>`):

1. `claim`, with `item`, `state` and `minutes`, `guard: ${{ false }}` and
   `labels: {}`. It needs no `open`.
2. `stuck`: when the claim's `exhausted` is true (`maxClaims`, 3 by default),
   move the item to `needs_attention`.
3. The work. Every step that works or moves the item has the guard
   `!model.method('lease-' + inputs.item + '-stage-<state>', 'keep', {'turn': steps.claim.outputs.turn}).mayWork`,
   written under `guard: >-`, since it has a `:` in it. Give `verify` the
   claim's `entered` as `since`, and its `lease` and `turn`: a finished review
   isn't paid for twice, and nothing is repaired once the claim is lost.
4. `failed`, after the last steps with `condition: { type: always }`: when
   `keep` doesn't say `lost` and the item is still in the state, move it to
   `needs_attention`. A run that didn't win the claim reads `lost`, so it
   doesn't stop the one at work.
5. `end`, after `failed` with `always`: `release`, with the claim's `subject`
   and `turn`, when `keep` says `mine`.

Steps 4 and 5 also run when `claim` itself failed, so their guards give `keep`
`steps[?'claim'].outputs.turn.orValue(0)`, not the `turn` of step 3.

[example-change-review.md](example-change-review.md) has both of its stages
written this way. The
[lease README](https://github.com/swamp-club/swamp-extensions/blob/main/factory/ledgers/lease/README.md#one-run-per-stage)
has the reasons, and a stage that holds a workspace.

- Checkouts that share a datastore share the claim too, when every one of them
  runs swamp 20261229.183410.0 or later, which the released `lease` and
  `workflows` require. But a checkout that is killed hasn't sent the others what
  it did, so one of them does that stage again. On S3 or GCS, use team mode
  ([operations.md](operations.md)).
- `claim` fails for an item that lost a move, before any work: see An item that
  lost a move.
- Set `minutes` longer than the stage can take (without it, the lease's `term`
  counts, 10 minutes). After that, a run on another computer, in another
  container or after a restart may start the work a second time. On the same
  computer a process that still runs keeps its claim for `maxHold`, or `minutes`
  when that is longer.
- Keep these steps in one job, since they read each other's outputs, and call no
  workflow from a stage but `@swamp/factory/verify`: after a restart swamp can
  go on with a called workflow while another run has the stage. The one
  exception is `outputs`, to ask people in a chat
  ([approvals.md](approvals.md)): its ledger records each attempt before
  anything is sent, so a second run doesn't send what the first one did.
- A stage that is cancelled goes to a person too.
- A run can be killed after its work and before the item moves, so do work that
  can be repeated.

## Running without serve

`@swamp/factory/drive` starts the workflow of the item's stage, then the next
one's, until a person is needed. Run it by hand, from an agent, from cron or in
CI:

```sh
swamp workflow run @swamp/factory/drive --input item=acme-42 --input next=acme_next
swamp data get acme-42 view-next
```

It needs stages that `claim`, and a method ending in `_next` that says what
comes next: copy "What comes next" from
[example-change-review.md](example-change-review.md). `action` in `view-next` is
`wait` (a person), `ended`, `stopped` (the stage failed, waits, or another run
has it), or `workflow` or `method` (there is more: run it again).

- What needs serve: webhooks, a rule that tells named people apart, and timers
  and stages that start with nobody running anything. Without it, everybody is
  this computer's user, a timer fires on the next `drive`, and a trigger's
  `schedule` doesn't fire.
- While a serve runs on the datastore, add `--server <url>`. Without it swamp
  refuses, and changes nothing.
- It fails (exit code 1) when a stage failed.
- After a crash, run it again: the stage that was cut off starts anew, at once
  on the same computer, elsewhere when the claim's `minutes` are up. After three
  starts (`maxClaims`) the item goes to a person.
- Under serve, a grant to run `drive` is a grant to move items.

## Healing stuck items

Without serve nothing notices a stage that never started, a run that was killed
or a timer that is overdue. So give every factory without serve
`@swamp/factory/heal`, from cron. It finds those items and drives each by one
stage. The stage's `claim` still decides, so an item somebody works on is left
alone. Under serve use the watcher instead. Serve sends lost starts again, and
goes on with a stage that was cut off when every one of its steps has a guard,
those of a workflow it calls included.

```sh
*/30 * * * * cd /path/to/repo && /path/to/swamp workflow run @swamp/factory/heal --input prefix=acme- --input next=acme_next
```

Cron's `PATH` is short, so give swamp's full path (`command -v swamp`).

- It needs `lease` and `workflows` 2026.12.29.2 or later, and a `next` method
  that answers `working`. With an older copy, `heal` refuses before it drives
  anything ("does not say which states work"), while `drive` still works: copy
  "What comes next" from [example-change-review.md](example-change-review.md)
  again.
- `quiet` (20 minutes) is how long an item must have been in its state, `most`
  (10) how many it drives in a pass. Set `minutes` (120) above your longest
  stage.
- Run it in one checkout only, one that knows the items: the one that opened
  them, or any after `swamp datastore config migrate`.
- A stage that ends well and moves nothing starts again in every pass, for ever
  if it releases its claim with `counts: false`. Keep such a stage cheap.

**A failed pass (exit code 1) means a person should look.** The end of its
output says what to do; `swamp data get healer-acme report-main` has it all:

| In the report | Means                                                                 | Do                                                                                                            |
| ------------- | --------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `failed`      | The drive failed and the item is still there                          | Read the `run` it names with `swamp workflow history get <run>`. The next pass tries again, until `maxClaims` |
| `lost`        | Its last move was cut off; not driven                                 | Repair it, as below                                                                                           |
| `missed`      | It was due and couldn't be tried                                      | Nothing, unless it comes back: the next pass takes it                                                         |
| `unknown`     | This checkout doesn't know it. Fails the pass only when it knows none | Run `heal` where the items were opened                                                                        |

A stage with a `failed` step has sent its item to `needs_attention`, so that one
shows under `moved` and doesn't fail the pass. Have somebody look for items in
`needs_attention` as well.

## An item that lost a move

A run killed in the very moment of a move leaves an item that still reads as in
its old state, and swamp refuses every other move (`lifecycle_transition_lost`).
`claim` then fails with "may have lost its move", so no paid work is done for
nothing. In the first two minutes it only answers `won: false`, since the move
may still be going on. A person repairs it:

1. Make sure no run is still working on the item, in any checkout. A move that
   another one is making looks the same.
2. See where it was going: `pendingTransition` in
   `swamp behavior get acme-42 --json`.
3. Find out whether the move's work was done, and set the state the item is
   really in: `swamp behavior lifecycle set acme-42 <state>`. While a serve
   runs, add `--server <url>`.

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
- A workflow that waits on another continues only once that one has settled. One
  with `autoContinue: false` settles only when a person recovers it, so it holds
  up every parent.
- A crash inside a transition leaves `lifecycle_transition_lost`: see An item
  that lost a move.

## The watcher

For a factory under serve; without one, use `heal` (Healing stuck items). The
kit has no watcher yet; add a scheduled workflow of your own (for example every
5 minutes) that, for each item:

- in a working state with no stage run since it entered, and older than 20
  minutes (serve resends lost signals for 15), sends the stage's signal again,
  with the trigger's `key` (`stage` above) and the item as scope;
- whose last stage run succeeded while the item stayed in the same state with
  the same `since` (a silent skip), sends the signal once, then tells a person;
- with a lost transition, a failed stage that didn't move it, or a refused
  start, tells a person and changes nothing.

A lost transition is an unsettled `_lifecycle_intent` record whose `runId` is
not the one in the item's `_lifecycle` record, or that has no such record beside
it. A move still running looks the same, so wait until it is old, and have the
person check that no run is still working on the item.

The watcher signs in as its own user, with `signal` on the stage workflows. An
example is in [example-change-review.md](example-change-review.md).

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
