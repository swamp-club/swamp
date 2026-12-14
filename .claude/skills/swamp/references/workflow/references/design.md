# Designing a Workflow

## Table of Contents

- [Principles](#principles)
- [How Far to Split](#how-far-to-split)
- [Worked Example: Triaging Support Tickets](#worked-example-triaging-support-tickets)
- [Review Checklist](#review-checklist)

A workflow that validates and runs can still be hard to work with: if one method
or one LLM prompt does everything, nobody can see what was decided along the
way, retry one stage, or check a stage's output before the next acts on it.
Design the graph first, then write the methods it needs.

## Principles

- **Sketch the graph before writing methods.** List the stages (read, decide,
  check, act), what each one produces and which stage needs it. The jobs and
  steps follow from that list.
- **Keep deterministic work apart from LLM reasoning.** Fetching, transforming,
  applying rules and calling APIs go in ordinary methods. An LLM call gets its
  own step that records what it decided and why, so the reasoning can be read
  and judged on its own.
- **Give each meaningful stage its own data.** A step that writes its result is
  something you can query, assert on and feed forward. How one step's data feeds
  the next is in [data-chaining.md](data-chaining.md).
- **Keep orchestration in the workflow.** Order, fan-out (`forEach`), conditions
  (`guard`, `dependsOn`), checks (`assert`) and approvals (`manual_approval`)
  belong in the YAML, where the run panel and run history show them, not in
  loops and `if`s inside one method.
- **Review the graph before calling it done.** Run the
  [Review Checklist](#review-checklist) against the workflow you built.

## How Far to Split

A step earns its place when someone would want to read its output, retry it
alone, or stop on it. A single action stays one method in one step. Do not split
a deterministic sequence that always succeeds or fails as a whole, and do not
add steps only to make the graph look busier.

## Worked Example: Triaging Support Tickets

The types below (`@myorg/helpdesk`, `@myorg/ticket-classifier`,
`@myorg/ticket-router`) are illustrative extensions, not published ones.

### Poorly decomposed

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

It runs, and afterwards there is one record saying how many tickets were
triaged. What the LLM decided for each ticket, which rule routed it and what was
posted are buried inside the method. A failed reply means running the LLM again
for every ticket, and nothing can check the classifications before customers see
replies.

### Well decomposed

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
      - name: every-ticket-routed
        description: Fail the run if any ticket has no queue
        dependsOn:
          - step: route
            condition:
              type: succeeded
        task:
          type: assert
          expr: >-
            data.latest("ticket-router", "routes").attributes.unrouted == 0
          message: "Some tickets were not routed to a queue"
  - name: reply
    description: Post the replies after a person checks them
    dependsOn:
      - job: route
        condition:
          type: succeeded
    steps:
      - name: review-replies
        description: A person reads the routes before anything is posted
        task:
          type: manual_approval
          prompt: "Check the routes and drafted replies before posting"
      - name: post-replies
        description: Post the replies and move the tickets
        dependsOn:
          - step: review-replies
            condition:
              type: succeeded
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
- **Check a stage before the next acts on it:** the `assert` step fails the run
  on a bad routing result, and `manual_approval` holds the replies for a person.
  A report can summarize the classifications after each run.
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
- Each stage someone would want to read, retry or stop on writes its own data.
- Order, fan-out, conditions, checks and approvals are in the YAML, not inside a
  method.
- Anything irreversible (posting, deleting, deploying) comes after an `assert`
  or `manual_approval` on the data it acts on.
- Every job and step has a `description` that says what it does.
- The workflow is not split further than the stages above need.
