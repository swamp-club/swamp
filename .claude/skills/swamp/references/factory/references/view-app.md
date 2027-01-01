# Factory view app: reference structure

A read-only swamp app that shows one team's factory: its items, its process,
each stage's design as slots → ledgers → gates, and each item's path. Build it
with [../../app/guide.md](../../app/guide.md); this file is the shape that has
worked. The factory's own meaning goes in `design.ts`, written by whoever
designed the factory. The rest is read from swamp.

## Contents

- Files
- app.yaml
- design.ts: what only the designer knows
- The reads
- Working out the design
- Views
- Rules

## Files

```text
extensions/apps/<factory>-view/
  app.yaml
  src/
    design.ts         the factory's meaning: written by hand, checked against swamp
    factory/
      load.ts         every read, behind one cache and a limit of 4 at a time
      process.ts      the lifecycle graph and stage workflows, as data
      anatomy.ts      slots, ledgers and gates from steps and pinned settings
      gate.ts         which notes each gate reads, from its CEL
      story.ts        an item's moves, runs, answers and notes, in time order
      redact.ts       hides anything secret-shaped before it is drawn
    views/
      Items.tsx       every item, finished ones included, filtered and paged
      FactoryPage.tsx the process: states, gates, timers, stages
      StagePage.tsx   one stage: its steps and its diagram
      StageDiagram.tsx slots → ledgers → gates, filled in for an item when given one
      ItemPage.tsx    one item: its path, what decided each step, its timeline
```

## app.yaml

```yaml
name: "@local/acme-view"
title: "Acme factory"
entry: dist/index.html
bridge: 1
platform: "1.15"
# data:read: items, notes and ledgers. catalog:read: the process and the stage
# workflows. runs:read: the stage runs and who started them.
capabilities: [data:read, catalog:read, runs:read]
run: []
methods: []
```

## design.ts: what only the designer knows

An app reading swamp can't tell what a state is for, what your own behaviors do,
or which decisions belong to people. Write those down here, in the words the
team uses. The app checks them against what it reads and shows every mismatch on
the process page:

- every state in `states` exists, and every state has an entry;
- every move in `people` exists, and no stage step makes it too, unless the
  entry says both may (`alsoStage: true`), which is checked both ways;
- every part in `parts` is used, and every own part used is in `parts`;
- every move is made by something: a stage, a timer, a person, or any workflow
  that ran for the factory, nested ones included (such as a move workflow that
  intake calls).

A wrong description or a wrong person can't be checked; say so on the page. Key
a part by its behavior name (`{item}-…`), or by its type when it is only named
in another part's settings, such as a lens's runner.

```ts
export const design = {
  prefix: "acme-",
  states: {
    planning: "An agent writes a plan and the checkers review it.",
    approving: "Waits for a person to approve the plan.",
  },
  people: { approve_plan: "the team lead, through acme-answer" },
  // your own behaviors, which match no kit slot
  parts: { "{item}-standin-coder": { role: "worker", what: "test stand-in" } },
};
```

## The reads

| To find                             | Request                                | Payload, as used                                                                                                                                                                                                                                                                                                                                                                         |
| ----------------------------------- | -------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Every item's state                  | `data.query`                           | predicate `modelType == "@swamp/factory/item" && name == "_lifecycle"`; `select: '{"name": modelName, "state": attributes.state, "since": attributes.transitionedAt, "method": attributes.method, "owner": attributes.lifecycleOwner}'`; `sort: { field: "createdAt", direction: "desc" }` (one object); `limit`. Rows are in `projected.rows`; the next page's `cursor` is `nextCursor` |
| The process                         | `model.get`                            | `{ modelIdOrName: <an item>, withLifecycleGraph: true }`; the graph is `lifecycle.graph`. Each stage is a `triggers[]` entry: its states in `in`, its workflow in `signal.workflow`. Reachable only through an item                                                                                                                                                                      |
| Item titles and fields              | `data.query`                           | `specName == "item"` for a page of names                                                                                                                                                                                                                                                                                                                                                 |
| The workflows                       | `workflow.search`, then `workflow.get` | those the process's triggers name, **and** those that ran for the item (from `workflow.run.search`): people's workflows, such as an answer or a resume, are named by no trigger                                                                                                                                                                                                          |
| An item's moves, notes and subjects | `data.query`                           | `version >= 0` over its `_lifecycle`, `_lifecycle_intent`, `note`, `item` and `subject` records; not `model.lifecycle.history`, which the local dashboard refuses                                                                                                                                                                                                                        |
| Ledger and slot settings, answers   | `data.query`                           | `version >= 0 &&` `specName in ["settings", "judged"]` for its `<item>-<ledger>` behaviors. Every version: a later answer about the same subject replaces the earlier one in the latest `judged`                                                                                                                                                                                         |
| Stage runs                          | `workflow.run.search`                  | `{ inputs: { item: <item> } }`; and running ones by `statuses`                                                                                                                                                                                                                                                                                                                           |
| Who started a run                   | `workflow.history.get`                 | `{ workflowIdOrName: <run id>, exactRun: true }`, its `initiatedBy`                                                                                                                                                                                                                                                                                                                      |

**Where an answer is:** in `judged`, each entry of `attributes.entries[]` names
its slot in `receipt.behavior`; the answer is `verdict` in findings,
`data.verdict` in evidence (`kind` is only what was checked), and `outcome` in
decision. Who approved what is in `requests-main` of `<item>-approval`.

## Working out the design

- **Slots:** a step calling `check` is a checker, `decide` a decider, `work` a
  worker, `deliver` an output, `receive` a source. Checkers are usually called
  by `@swamp/factory/verify`, not by a stage step: read them from that step's
  `inputs.checkers` (and a worker from `repairWith`). A ledger's pinned settings
  name more: `requiredVerifiers` and `requiredEvidence` (checkers, a worker for
  kind `work`), `questions.*.deciders`, `purposes.*.output`, `source`.
- **Ledgers:** steps that `open` a `@swamp/factory/*` ledger type, named
  `<item>-<ledger>`.
- **Gates:** each transition's `requires.when`. The notes it reads are the
  `self.data["note-<ledger>-<kind>"]` it names. Recompute the CEL only to show
  which condition holds, and label it as the app's reading.
- **Moves:** each version of `_lifecycle`, in order. Loops (back to a state
  already visited) are drawn as loops. What made a move: the one run going at
  its `transitionedAt` that has a step calling its method, with no slack in time
  (a refused run just before it is not the one). With several or none, it is
  "unknown".
- **Stages:** a `triggers[]` entry whose workflow only shows the item (such as
  `outputs`) is an output, not a stage; draw it apart from the stages.
- **Intake:** a source's runs don't name the item in their inputs; find them
  through the signals ledger's events for the item, or show intake as "unknown".
- **The process page** checks `design.ts` against the runs of more than one item
  (the newest few in each state), so what it can check doesn't depend on which
  item is newest.
- **People:** a state no slot works in (`approving`) shows the person's move
  from `design.people` and the workflow that ran it, with who started that run.

## Views

Write notes in words ("clean", "1 blocking", "needs a person"), never raw JSON,
and make every view fit a phone.

1. **Items:** every item across the factory, finished ones included, by state
   and outcome, newest first, 25 to a page, with search.
2. **Process:** the states in order, working, waiting and final ones marked;
   each gate with its message; timers; the stage each state starts.
3. **Stage:** its steps, and the diagram: slots by role on the left, the ledgers
   they write in the middle, the gates that read those notes on the right.
4. **Item:** its path through the states; for the chosen step, the same diagram
   filled in (each slot's answer, each ledger's note, each gate taken or held);
   then the timeline of moves, runs, answers and notes.

## Rules

- `swamp app dev` can miss edits on a busy machine; restart it before trusting
  what a change shows.
- Read only. Poll no faster than once a minute, and not while the tab is hidden.
  Refetch on changes at most every 15 seconds. Never more than 4 requests at
  once.
- Page every list. Read only recent runs.
- Never draw a secret: pass every setting through `redact.ts`, and test it with
  made-up values.
- Show "unknown" where swamp doesn't say: who or what moved an item (match runs
  by method and time, and say so), step guards (`workflow.get` leaves them out),
  a slot's contract version, and a factory that has no items yet.
