# Designing a Workflow

## Table of Contents

- [Principles](#principles)
- [How Far to Split](#how-far-to-split)
- [Worked Example: Triaging Support Tickets](#worked-example-triaging-support-tickets)
- [Review Checklist](#review-checklist)

A workflow that validates and runs can still be hard to work with: if one method
or one LLM prompt does everything, nobody can see what was decided along the
way, retry one stage, or judge the quality of a stage. Design the graph first,
then write the methods it needs.

## Principles

- **Sketch the graph before writing methods.** List the stages (for example
  fetch, decide, apply), what each one produces and which stage needs it. The
  jobs, steps and methods follow from that list.
- **Keep deterministic work apart from LLM reasoning.** Fetching, transforming,
  applying rules and calling APIs go in ordinary methods. An LLM call gets its
  own method and step that records what it decided and why, so the reasoning can
  be read and judged on its own.
- **Give each meaningful stage its own data.** A step that writes its result is
  something you can query and feed forward. How one step's data feeds the next
  is in [data-chaining.md](data-chaining.md).
- **Keep orchestration in the workflow.** Order, fan-out (`forEach`) and
  conditions (`guard`, `dependsOn`) belong in the YAML, where the run panel and
  run history show them, not in loops and `if`s inside one method.
- **Review the graph before calling it done.** Run the
  [Review Checklist](#review-checklist) against the workflow you built.

## How Far to Split

A step earns its place when someone would want to read its output, retry it
alone, or judge it. A single action stays one method in one step: a nightly
snapshot or a scheduled report is one step, not a lookup, a check and an action.
Do not split a deterministic sequence that always succeeds or fails as a whole,
and do not add steps, checks included, that nobody would read or act on.

## Worked Example: Triaging Support Tickets

The types below (`@myorg/helpdesk`, `@myorg/ticket-classifier`,
`@myorg/ticket-router`) are illustrative extensions, not published ones.

### Poorly decomposed

One step calls one method, and the method does every stage:

```yaml
name: triage-tickets
description: Triage open support tickets
version: 1
jobs:
  - name: triage
    description: Triage every open ticket
    steps:
      - name: triage-all
        description: Fetch, classify, route and reply to every open ticket
        task:
          type: behavior
          behaviorType: "@myorg/ticket-triage"
          behaviorName: ticket-triage
          methodName: run
```

```typescript
// the run method: every stage in one loop, only a count is recorded
execute: async (_args, context) => {
  const tickets = await helpdesk.listOpen();
  for (const ticket of tickets) {
    const label = await llm.classify(ticket); // decision and reasoning lost
    const queue = rules[label] ?? "triage"; // routing hidden in code
    await helpdesk.reply(ticket.id, queue);
  }
  const handle = await context.writeResource("result", "result", {
    triaged: tickets.length,
  });
  return { dataHandles: [handle] };
},
```

It runs, and afterwards there is one record saying how many tickets were
triaged. What the LLM decided for each ticket and which rule routed it are
buried inside the method. A failed reply means running the LLM again for every
ticket, and nobody can judge the classifications.

### Well decomposed

Each stage is its own method and step, and each writes its own data: `listOpen`
writes the tickets, `classify` writes one classification with its reasoning per
ticket, `route` writes the routes, and `applyRoutes` replies.

```yaml
name: triage-tickets
description: Triage open support tickets
version: 1
jobs:
  - name: fetch
    description: Read the open tickets
    steps:
      - name: list-open
        description: List open tickets from the helpdesk API
        task:
          type: behavior
          behaviorType: "@myorg/helpdesk"
          behaviorName: helpdesk
          methodName: listOpen
  - name: classify
    description: Classify each ticket with an LLM
    dependsOn:
      - job: fetch
        condition:
          type: succeeded
    steps:
      - name: classify-${{ self.ticket.id }}
        description: Classify one ticket and record the reasoning
        forEach:
          item: ticket
          in: ${{ data.latest("helpdesk", "open-tickets").attributes.tickets }}
        task:
          type: behavior
          behaviorType: "@myorg/ticket-classifier"
          behaviorName: ticket-classifier
          methodName: classify
          inputs:
            ticketId: ${{ self.ticket.id }}
  - name: route
    description: Decide where each ticket goes
    dependsOn:
      - job: classify
        condition:
          type: succeeded
    steps:
      - name: route
        description: Apply the routing rules to the classifications
        task:
          type: behavior
          behaviorType: "@myorg/ticket-router"
          behaviorName: ticket-router
          methodName: route
          inputs:
            runId: ${{ run.id }}
  - name: reply
    description: Reply to each ticket and move it to its queue
    dependsOn:
      - job: route
        condition:
          type: succeeded
    steps:
      - name: apply-routes
        description: Post the replies and move the tickets
        task:
          type: behavior
          behaviorType: "@myorg/helpdesk"
          behaviorName: helpdesk
          methodName: applyRoutes
```

`fetch` and `classify` are separate jobs because `forEach.in` resolves at job
start and only sees data from earlier jobs. The router reads the classifications
in code, as [joins.md](../../data/references/joins.md) recommends, rather than
in CEL.

What this buys at run time:

- **Read every LLM decision with its reasoning:**
  `swamp data query 'workflowRunId == latestRun("triage-tickets") && jobName == "classify" && name == "classification" && version >= 0' --select content`.
  Each forEach iteration writes a version, so `version >= 0` returns them all;
  add `stepName == "classify-<id>"` for one ticket.
- **Judge a stage:** because the classifications are their own data, a report
  can summarize them after each run. If the replies should wait for a person or
  a condition, an `assert` or `manual_approval` step fits between `route` and
  `reply`; add one only where someone would stop the run on its result.
- **Retry without redoing earlier stages:** when a run fails at a stage,
  `swamp workflow resume triage-tickets --from <step>` re-enters that failed run
  there and keeps the stages before it; `--from` works on failed runs only.
  `swamp workflow resume triage-tickets --run <id>` retries just the failed
  steps. Resuming at a `forEach` step re-runs every iteration that its `guard`
  does not skip, so add a guard (see "Guard" in [reference.md](../reference.md))
  when repeating the LLM calls is costly.

## Review Checklist

Before calling a workflow done, check that:

- Each LLM call is its own step and writes what it decided and why.
- Each stage someone would want to read, retry or judge writes its own data.
- Order, fan-out and conditions are in the YAML, not in loops inside a method.
- No method does several stages that the graph could show as separate steps.
- Every job and step has a `description` that says what it does.
- The workflow is not split further than the stages above need: a single action
  is one step.
