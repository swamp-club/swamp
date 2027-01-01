# A person's approval

How a factory asks people, takes their answers and goes on. Settings, methods
and the note of the `approval` ledger are in [catalog.md](catalog.md).

## Contents

- Approval or decision
- The process
- Asking, and then moving
- Answering
- The state that waits
- Asking in a chat
- Answering through an app
- Who may run what
- When something goes wrong

## Approval or decision

| Use        | When                                                                                        | What counts                                                                                                                         |
| ---------- | ------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `approval` | A person must say yes to this version, whatever the rules or an AI think                    | The person's own answer, which serve checked. It counts different people, keeps a rejection, and can keep the author from approving |
| `decision` | A rule or an AI answers first, and a person is needed only for some items or to overrule it | The outcome of a question. Somebody `overrideWhen` allows can replace it, and the last one allowed stands                           |

The software factory asks for every plan, so it uses `approval`. The change
review's rules pass most requests, so it uses `decision` with an override. A
decider's outcome is never a person's approval.

## The process

The process in [process-and-stages.md](process-and-stages.md) has all of this:

- The way into `approving` needs the note, `waiting` or `approved`.
- `advance` doesn't run in `approving`. `acme_replan` takes the item back first.
- `acme_approve` needs `state == "approved"` and `!unchecked`; `acme_reject`
  needs `rejected`. It leads back to `planning` here; a final `rejected` is just
  as good.
- Nothing else leads behind the approval, not even from `needs_attention`. A way
  around it that is meant, such as for small changes, is named in
  `withoutApproval` for `process@1`.
- `approving` has no timer: an item may wait long without being stuck. It is in
  `nonWorkingStages`, since its stage only looks for an answer.

Open the ledger as `<item>-approval` in the workflow that opens the item, with
`people` written there and never taken from an input. Whoever runs `open` first
settles who may approve.

## Asking, and then moving

The end of the stage before the wait, after its checks. `look` is a step that
runs the item's `summary`:

```yaml
- name: ask
  dependsOn:
    - { step: verify, condition: { type: succeeded } }
  guard: >-
    ${{ !model.method('lease-' + inputs.item + '-stage-planning', 'keep', {'turn': steps.claim.outputs.turn}).mayWork }}
  task:
    type: behavior
    behavior: ${{ inputs.item }}-approval
    methodName: ask
    inputs: { subject: "${{ steps.look.outputs.subjects.plan }}" }
# Only if an output asks people, for example in a chat. Else `move` follows `ask`.
- name: tell
  dependsOn:
    - { step: ask, condition: { type: succeeded } }
  guard: >-
    ${{ !model.method('lease-' + inputs.item + '-stage-planning', 'keep', {'turn': steps.claim.outputs.turn}).mayWork }}
  task:
    type: workflow
    workflowIdOrName: outputs
    inputs: { item: "${{ inputs.item }}" }
- name: move
  dependsOn:
    - { step: tell, condition: { type: succeeded } }
  guard: >-
    ${{ !model.method('lease-' + inputs.item + '-stage-planning', 'keep', {'turn': steps.claim.outputs.turn}).mayWork }}
  task:
    type: behavior
    behavior: ${{ inputs.item }}
    methodName: acme_planned
```

`tell` is only for asking in a chat. Without it, `move` follows `ask`.

## Answering

People run this themselves, signed in to serve:

```yaml
# workflow: acme-answer
inputs:
  properties:
    item: { type: string }
    # The version you looked at, from the item's note.
    subject: { type: string }
    approval: { type: string }
    answer: { type: string, enum: [approved, rejected] }
    reason: { type: string, default: "" }
  required: [item, subject, approval, answer]
jobs:
  - name: answer
    steps:
      # First, and only here: it counts for the person who starts this run.
      - name: answer
        task:
          type: behavior
          behavior: ${{ inputs.item }}-approval
          methodName: answer
          inputs:
            subject: ${{ inputs.subject }}
            approval: ${{ inputs.approval }}
            answer: ${{ inputs.answer }}
            reason: ${{ inputs.reason }}
      - name: look
        dependsOn:
          - { step: answer, condition: { type: succeeded } }
        guard: ${{ false }}
        task:
          type: behavior
          behavior: ${{ inputs.item }}
          methodName: summary
      - name: approve
        dependsOn:
          - { step: look, condition: { type: succeeded } }
        guard: >-
          ${{ steps.look.outputs.notes['note-approval-plan'] == null || steps.look.outputs.notes['note-approval-plan'].state != 'approved' || data.lifecycleState(inputs.item) != 'approving' }}
        task:
          type: behavior
          behavior: ${{ inputs.item }}
          methodName: acme_approve
      - name: reject
        dependsOn:
          - { step: look, condition: { type: succeeded } }
        guard: >-
          ${{ steps.look.outputs.notes['note-approval-plan'] == null || steps.look.outputs.notes['note-approval-plan'].state != 'rejected' || data.lifecycleState(inputs.item) != 'approving' }}
        task:
          type: behavior
          behavior: ${{ inputs.item }}
          methodName: acme_reject
```

```sh
swamp workflow run acme-answer --server wss://swamp.example.com \
  --input item=acme-42 --input 'subject=plan:acme-42@v1#1' \
  --input approval=owner --input answer=approved
```

- `answer` is the first step of a run of its own, never after a wait or a
  `manual_approval`, and no other workflow calls this one. Else it is refused.
- `subject` is the version the person read, from the item's note or the ledger's
  `show`. Never look it up in the workflow.
- An agent that uses a person's token is that person. Give agents tokens of
  their own, for a principal that isn't in `people`.

## The state that waits

The stage of `approving`. It finds an answer whose run was killed before it
moved the item, or that came before the item was there:

```yaml
# workflow: acme-approving
trigger: { signal: { key: stage, scope: item } }
inputs:
  properties:
    item: { type: string }
    id: { type: string, default: "" }
  required: [item]
jobs:
  - name: stage
    steps:
      - name: claim
        labels: {}
        guard: ${{ false }}
        task:
          type: behavior
          behaviorType: "@swamp/factory/lease"
          behaviorName: lease-${{ inputs.item }}-stage-approving
          methodName: claim
          inputs:
            item: ${{ inputs.item }}
            id: ${{ inputs.id }}
            state: approving
            minutes: 10
      - name: find
        dependsOn:
          - { step: claim, condition: { type: succeeded } }
        guard: >-
          ${{ !model.method('lease-' + inputs.item + '-stage-approving', 'keep', {'turn': steps.claim.outputs.turn}).mayWork }}
        task:
          type: behavior
          behavior: ${{ inputs.item }}
          methodName: summary
      # Writes nothing unless the note was left unfinished.
      - name: ask
        dependsOn:
          - { step: find, condition: { type: succeeded } }
        guard: >-
          ${{ !model.method('lease-' + inputs.item + '-stage-approving', 'keep', {'turn': steps.claim.outputs.turn}).mayWork }}
        task:
          type: behavior
          behavior: ${{ inputs.item }}-approval
          methodName: ask
          inputs: { subject: "${{ steps.find.outputs.subjects.plan }}" }
      - name: look
        dependsOn:
          - { step: ask, condition: { type: succeeded } }
        guard: >-
          ${{ !model.method('lease-' + inputs.item + '-stage-approving', 'keep', {'turn': steps.claim.outputs.turn}).mayWork }}
        task:
          type: behavior
          behavior: ${{ inputs.item }}
          methodName: summary
      - name: approve
        dependsOn:
          - { step: look, condition: { type: succeeded } }
        guard: >-
          ${{ !model.method('lease-' + inputs.item + '-stage-approving', 'keep', {'turn': steps.claim.outputs.turn}).mayWork || steps.look.outputs.notes['note-approval-plan'] == null || steps.look.outputs.notes['note-approval-plan'].state != 'approved' }}
        task:
          type: behavior
          behavior: ${{ inputs.item }}
          methodName: acme_approve
      - name: reject
        dependsOn:
          - { step: look, condition: { type: succeeded } }
        guard: >-
          ${{ !model.method('lease-' + inputs.item + '-stage-approving', 'keep', {'turn': steps.claim.outputs.turn}).mayWork || steps.look.outputs.notes['note-approval-plan'] == null || steps.look.outputs.notes['note-approval-plan'].state != 'rejected' }}
        task:
          type: behavior
          behavior: ${{ inputs.item }}
          methodName: acme_reject
      - name: end
        labels: {}
        dependsOn:
          - { step: approve, condition: { type: always } }
          - { step: reject, condition: { type: always } }
        guard: >-
          ${{ !model.method('lease-' + inputs.item + '-stage-approving', 'keep', {'turn': steps[?'claim'].outputs.turn.orValue(0)}).mine }}
        task:
          type: behavior
          behavior: lease-${{ inputs.item }}-stage-approving
          methodName: release
          inputs:
            subject: ${{ steps.claim.outputs.subject }}
            turn: ${{ steps.claim.outputs.turn }}
            counts: false
```

## Asking in a chat

An output posts the question. Use output-http's settings "Slack, to ask for an
approval" from
[its README](https://github.com/swamp-club/swamp-extensions/blob/main/factory/slots/output-http/README.md#slack-to-ask-for-an-approval),
for the output and for the outputs ledger, with its workflows `outputs` and
`outputs-again`. It needs the `outputs` ledger 2026.12.31.1 or later.

- **Run `outputs` between `ask` and `move`,** as `tell` does above. A new
  question is a new version of the message, and the item takes none while it
  waits.
- **Trigger `outputs` in every state as well,** so that the button goes away
  once it is decided:

  ```ts
  triggers: [
    ...[...workingStates, ...nonWorkingStages].map(/* as in the process */),
    ...states.filter((state) => state !== "new").map((state) => ({
      on: { transition: { to: state } },
      signal: {
        workflow: "outputs",
        key: "item-changed",
        scope: "${{ self.name }}",
        payload: { item: "${{ self.name }}" },
      },
    })),
  ],
  ```

  For `process@1`, add the states that only start `outputs` (`needs_attention`,
  `done`) to the `nonWorkingStages` you give it, not to the list above, which
  starts stages.
- **Show nothing that changes during the wait,** such as how many have answered.
  A render that makes something else is refused until the item leaves the state.
- **Give each of its four steps** (`prepare`, `open`, `render`, `deliver`)
  `guard: ${{ false }}`. If the README's copy has none yet, add them. A guard
  that is true skips its step, so this one never skips. Having it tells swamp
  that the step may run again after it was cut off. Without it, a stage that was
  in `tell` when serve was stopped doesn't go on by itself. It is safe:
  `prepare` saves nothing, `open` with the same settings changes nothing,
  `render` works out the same content, and `deliver` asks the ledger whether
  there is anything to send.
- **Install `outputs-again`, the one on a schedule.** After a post was cut off,
  `deliver` sends nothing while it may still land, and the item goes on to wait.
  Only this workflow then posts a question that never arrived.
- A chat that is down holds nothing up. With `whenUnsure: resend`, serve ending
  in the middle of a post can leave two messages. Both ask about the same
  version, so that does no harm.

## Answering through an app

People can answer from the chat through an app that they linked to serve. The
kit has no such app: the user writes or has one. Say so in the plan. What it
must do is in
[the ledger's README](https://github.com/swamp-club/swamp-extensions/blob/main/factory/ledgers/approval/README.md#through-an-app-people-linked).

- List the app in the approval:
  `{ from: [ann, bob], need: 2, apps: { chat: 1 } }`. The number is how many
  people can count through it. Keep it below `need`, so that somebody signs in
  directly: whoever controls the app could answer for everybody who linked it.
- Without `apps`, no app's answer is taken, not even a rejection.
- Give the app the workflow that answers and no other, and register it with
  `--require-email-match`. Every serve needs swamp 20261231.121002.0 or later.

```sh
swamp access integration register chat --name Chat --require-email-match \
  --ceiling run,read=workflow:acme-answer --ceiling 'read=data:acme-*'
swamp access grant create --subject user:ann --allow read \
  --on 'data:acme-*' --when 'name.endsWith("-approval")'
```

## Who may run what

```sh
swamp access grant create --subject user:ann --allow run,read \
  --on workflow:acme-answer
```

Give approvers this, and nothing on the item or its ledgers. Keep `open` and
`repin` for the owner: they decide who may approve. With sign-in on,
`service:lifecycle-trigger` needs `signal` on `outputs` and `acme-approving`
too.

Without a server nobody checks who answers. The ledger then takes answers only
with `signIn: not_checked`, the note says `unchecked: true`, and the gate above
stays shut. Leave `!unchecked` out of it, and give `process@1`
`uncheckedApprovals: true`, only if the user says that is enough.

## When something goes wrong

| What                                        | Do                                                                             |
| ------------------------------------------- | ------------------------------------------------------------------------------ |
| An answer is refused                        | The message says what is missing, and names a principal that isn't in `people` |
| `subject_not_current`                       | Somebody made a newer version: read and answer that one                        |
| The answer's run was killed                 | Start it again with the same answer. What was saved isn't saved twice          |
| Approved, but the item waits                | The same                                                                       |
| Approved, but `acme_approve` is refused     | A check found something since: `acme_replan`, then a new version               |
| Rejected before the item was in `approving` | `acme_planned` is refused, so the item goes to `needs_attention`               |
| A render is refused while the item waits    | Its content changed: show nothing that changes there. The next state shows it  |
| Nobody answers                              | It waits for ever. Have a schedule of your own look for items in that state    |
