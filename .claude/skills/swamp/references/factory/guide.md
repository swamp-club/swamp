# Build a Swamp Factory

A factory moves items (issues, alerts, requests) through stages until they're
done, with as few people as the team chooses. Build it from the
`@swamp/factory/*` extensions:

- **Slots do the work:** a source takes events in, a worker does the work, a
  checker judges it, a decider chooses, an output acts outside. Each slot has
  fillers to pick from, or write your own.
- **Ledgers keep the score:** each item has its own ledgers (findings, evidence,
  decision, approval, plan, …), named `<item>-<ledger>`. A ledger writes a note
  onto the item, and nothing else may.
- **The process ties them together:** your own extension attaches a lifecycle to
  `@swamp/factory/item`. Its gates read the notes; its stages are workflows
  started by signals.

Build from this kit. Don't search the registry for other factory or pipeline
extensions first; do that only when the user names one or asks for alternatives.

Swamp needs a swamp-club sign-in (`swamp auth login`) before `swamp repo init`,
on every machine that runs serve or pulls extensions.

## Workflow

1. **Ask before building.** A factory built on guesses fails exactly where it
   matters, so find out what the user hasn't said. Ask two or three questions at
   a time, only those the request leaves open, and offer likely answers:
   - **The item:** what moves through (an issue, an alert, a request), and where
     it comes from (a webhook, a person, a schedule)?
   - **Done:** what is the last state, and what happens outside when it's
     reached (a merge, a release, a message)?
   - **The work:** does an agent or command do work, or is it only checked and
     decided? Which agent (Claude Code, Codex), and in which repository?
   - **The checks:** which commands or reviews prove the work is right, and
     which findings block?
   - **The decisions:** which can rules make, which can an AI make with what
     confidence, and which must a person make?
   - **People:** who may approve, how many of them must, and may the author? Who
     may override a rule, and who may change settings?
   - **Where people answer:** signed in to serve, or from a chat? The kit can
     post the question; the app that takes the answer is the user's own.
   - **Where it runs:** one machine or several clones, which datastore (local,
     S3, GCS), remote workers?
   - **Outside services:** where status goes (Discord, Slack, a ticket), and
     where the secrets live?
   - **A version:** what identifies the thing checked (a commit, a file's hash,
     a text)? That is the subject's digest.
   - **Failure:** on a "no" or a failed check, is the item rejected for good, or
     sent back to be fixed and checked again?
   - **Afterwards:** is finished work watched for a while, to learn which checks
     let bad work through?
   - **Stuck:** who is told when an item is stuck, and after how long?
   - **Sign-in:** will people reach serve with tokens? A person's approval or
     override needs it.
   - **Volume:** how many items, and how fast? Each stage takes seconds to tens
     of seconds under serve.
   - **Serve or not:** must stages start by themselves, webhooks arrive, or
     named people approve? Then `swamp serve`. Otherwise `drive` runs it on one
     machine, by hand or from cron, and `heal` from cron restarts what got
     stuck.
   - **For items that come back (alerts):** which events belong together, how
     often one may return before a person looks, when it is over, and where a
     waiting person is told.

   Summarise the answers as the factory's states and gates. Say in the same plan
   that the factory comes with a swamp app that shows its items, the process and
   what decided each step, so the user isn't surprised by it in step 8. Confirm
   the plan before writing anything.
2. **Choose the parts** from the table below, and pull them. Read only the
   sections of [references/catalog.md](references/catalog.md) for the parts
   chosen.
3. **Start from a recipe** in [references/recipes.md](references/recipes.md)
   when one is close: software factory, lights-off alert triage, or change
   review.
   [references/example-change-review.md](references/example-change-review.md) is
   a complete, tested factory: process, stages, a person's answer, resuming, the
   watcher and grants. Copy its shape.
4. **Write the process and stages** following
   [references/process-and-stages.md](references/process-and-stages.md): the
   lifecycle with its gates, timers and `needs_attention`; a stage workflow per
   working state that claims its turn, opens its ledgers and slots, does the
   work, runs `@swamp/factory/verify`, and moves the item; the ask-once decider
   pattern; guards; a watcher, or `heal` without serve.
5. **Apply the rules** in [references/rules.md](references/rules.md) while
   writing. Each one closes a real failure: false passes, lost updates,
   duplicate actions, stuck items.
6. **Set up how it runs:** serve, grants and the datastore with
   [references/operations.md](references/operations.md), or `drive` without a
   server and `heal` from cron (Running without serve in
   [references/process-and-stages.md](references/process-and-stages.md)).
7. **Verify before trusting it:** run `assertProcessConformance` (`process@1`)
   on the process; take one item through by hand (run each stage's workflow with
   `swamp workflow run <stage> --input item=<item>`, no serve needed) as far as
   the first person's decision, since an `overrideWhen` names a signed-in user
   and needs serve; then one through serve or `drive`; then kill it mid-stage
   and watch the item go on.
8. **Give the team a view of the factory.** A factory is many workflows and
   behaviors, which the dashboard lists flat, so always build a swamp app for
   it, the one the plan named, with [../app/guide.md](../app/guide.md). Build it
   now, while you know the design: a generic app knows only the kit, not what
   each state is for, what your own behaviors do, or which decisions belong to
   people. Put that design into the app, and check it against the live lifecycle
   and pinned settings. Read-only (`data:read`, `catalog:read`, `runs:read`). It
   shows:
   - every item across factories, finished ones included, filtered by factory,
     state and outcome;
   - the process: states, gates with their messages, timers, and the stage each
     state starts;
   - each stage's design: slots by role, the ledgers they write, and the gates
     that read those notes, drawn as slots → ledgers → gates;
   - each item's path (loops shown as loops) and timeline: what moved it, each
     slot's answer, each ledger's note, and the gate that passed or held it.

   Start from the reference structure in
   [references/view-app.md](references/view-app.md): its files, the reads that
   work, and a `design.ts` for what only the designer knows. Show "unknown"
   where swamp doesn't expose something (who moved an item, step guards), never
   a guess. Poll no faster than once a minute, page every list, and never show
   secret values.

   When it's built, tell the user plainly:
   - that the factory's app is built, its name, and its folder
     (`extensions/apps/<folder>`);
   - how to open it: approve it once with `swamp app approve <name>`, which they
     run themselves, then run `swamp dashboard` and choose "Open apps". Until
     it's approved it isn't listed there. Under serve, viewers also need a
     grant;
   - that it's theirs to change, by asking you, or by editing `src/design.ts`
     and `src/views/` and running `swamp app build` in its folder
     ([../app/guide.md](../app/guide.md)).

   End with one open question: what would they like changed in it, such as its
   views, terms, layout or what it shows first? It's an offer. If they want
   nothing changed, the factory is done.

When something is stuck or refused, go straight to the troubleshooting table in
[references/operations.md](references/operations.md).

## Choose the parts

| Need                                       | Pull                                                   | Notes                                                                                                                                           |
| ------------------------------------------ | ------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| Every factory                              | `item`, `lease`, `workflows`                           | The thing moving through, one run per stage (`claim`), and `verify`, `drive` and `heal`                                                         |
| Items from a webhook or feed               | `source-payload`, `signals`                            | Map payloads by CEL; dedupe; correlate into items                                                                                               |
| A plan before work                         | `plan`                                                 | Versioned by content; checkers review its file                                                                                                  |
| Agent does the work                        | `worker-agent`, `lease`                                | Claude Code or Codex in a sandbox, a fresh clone per attempt; the worker commits. Another agent or sandbox: your own worker passing `worker@1`  |
| Command checks (tests, lint, grep)         | `checker-command`, `findings`, `evidence`, `workflows` | `verify` runs checkers, and can repair                                                                                                          |
| AI review from one angle                   | `checker-lens`, `findings`, `evidence`, `workflows`    | Reads only its `workingDir`; on a remote worker from 2026.12.27.1 (absolute `workingDir`, `documents: [plan]`)                                  |
| Rule decisions                             | `decision`, `decider-rules`                            | CEL rules over facts in ledgers                                                                                                                 |
| AI or classifier decisions                 | `decision`, `decider-method`                           | Calls any behavior's method; fails closed to `needs_person`                                                                                     |
| Rules before AI                            | `decision`, `decider-rules`, `decider-method`          | `precedence` and `ranked` caps                                                                                                                  |
| A person's approval                        | `approval`                                             | Different people, rejections, no author; from a chat too, through an app of the user's. Read [references/approvals.md](references/approvals.md) |
| Act outside (chat, tickets)                | `outputs`, `output-http`                               | Desired state first; never blocks the item                                                                                                      |
| Repair failed checks                       | `worker-agent` as `repairWith` on `verify`             | Only where the stage's checkers cover its gate                                                                                                  |
| The item's clone, and its commit delivered | `workspace-git`                                        | Prepare a clone per item on any machine, save the commit into swamp, push it from serve; `done` waits for `delivered`                           |
| A record of what let a version through     | `attestation`                                          | Checks, evidence and decisions behind one version. Not a signature                                                                              |
| Learn from what went bad                   | `outcome`, `learner-rules`                             | Keeps reverts and reopened items; proposes which checker or decider a person should look at                                                     |

Pull each with `swamp extension pull @swamp/factory/<name>`, without a version,
and update them all together.

**A person's approval is the `approval` ledger.** Use it wherever a person must
say yes: it keeps the person's own answer, which serve checked, for the exact
version they read. Use the decision ledger with an override where a rule or an
AI answers first and a person only replaces that, as in the change review. A
question there needs at least one decider, so it can't be for a person alone.
[references/approvals.md](references/approvals.md) has the stages, the workflow
people answer with, chats and apps.

**Not in the kit yet:** an app that takes answers from a chat, a signer, the
stage template and intake workflows. Write these as small behaviors, workflows
or an app of your own. (A pull request is an output-http object, waiting for
workspace-git's `delivered`.)

## Hard limits to state up front

- On S3 or GCS datastores, run in team mode
  ([../serve/team-mode.md](../serve/team-mode.md)): serve owns the datastore,
  members' checkouts go through it, and with several serves only the elected
  leader runs work. Clones that write the datastore directly can deliver an
  output twice (swamp #6382).
- Nothing in the kit turns "couldn't decide" into an outcome. Undecided means
  `needs_person`, and a person resolves it.
- Grants protect serve only; anyone using the repository locally can run any
  method.
