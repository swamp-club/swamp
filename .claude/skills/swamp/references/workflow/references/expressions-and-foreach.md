# Expressions, forEach, and Data Tracking

## forEach Iteration

Steps can iterate over arrays or objects using `forEach`. Each iteration creates
a separate step instance.

swamp's CEL has no `range()` or other list generator: build the list from a
literal (`${{ ["a", "b"] }}`), a workflow input, or data (`data.latest`,
`data.query`). `swamp workflow validate` refuses a call to a function swamp does
not provide.

### Iterate Over Array

```yaml
inputs:
  properties:
    environments:
      type: array
      items: { type: string }
      minItems: 1

jobs:
  - name: deploy-all
    steps:
      - name: deploy-${{self.env}}
        forEach:
          item: env
          in: ${{ inputs.environments }}
        task:
          type: behavior
          behavior: my-service
          methodName: deploy
          inputs:
            environment: ${{ self.env }}
```

With `--input '{"environments": ["dev", "staging", "prod"]}'`, creates steps:

- `deploy-dev`
- `deploy-staging`
- `deploy-prod`

### Iterate Over Object

```yaml
inputs:
  properties:
    tags:
      type: object
      additionalProperties: { type: string }

jobs:
  - name: apply-tags
    steps:
      - name: tag-${{self.tag.key}}
        forEach:
          item: tag
          in: ${{ inputs.tags }}
        task:
          type: behavior
          behavior: tag-manager
          methodName: apply
          inputs:
            key: ${{ self.tag.key }}
            value: ${{ self.tag.value }}
```

With `--input '{"tags": {"env": "prod", "team": "platform"}}'`, creates steps:

- `tag-env` (with `self.tag.key="env"`, `self.tag.value="prod"`)
- `tag-team` (with `self.tag.key="team"`, `self.tag.value="platform"`)

### Dynamic Targeting

During forEach expansion, `self.*` expressions resolve in **any** task field —
the step `name`, behavior targets (`behavior`, `behaviorName`, `methodName`),
workflow targets (`workflowIdOrName`), `inputs`, and shell `args` — so each
iteration can pick a different target:

```yaml
steps:
  - name: summary-${{ self.region }}
    forEach:
      item: region
      in: ${{ inputs.regions }}
    task:
      type: behavior
      behavior: aws-alarms-${{ self.region }}
      methodName: get_summary
      inputs:
        historyHours: 24
```

With `regions: ["us-east-1", "eu-west-1"]`, this creates two steps targeting
`aws-alarms-us-east-1` and `aws-alarms-eu-west-1` respectively. The resolved
names appear in `--last-evaluated` output.

The same applies to workflow tasks, so a planner can emit waves whose items each
select a workflow implementation:

```yaml
steps:
  - name: apply-${{ self.item.host }}-${{ self.item.capability }}
    forEach:
      item: item
      in: ${{ inputs.items }}
    task:
      type: workflow
      workflowIdOrName: ${{ self.item.implementation.workflowIdOrName }}
      inputs:
        host: ${{ self.item.host }}
```

`vault.*`/`env.*` and step-output/`data.*` references are left untouched during
expansion — they resolve at their own runtime/execution stage.

### forEach Variables

| Variable            | Description                    |
| ------------------- | ------------------------------ |
| `self.{item}`       | Current item (array iteration) |
| `self.{item}.key`   | Key name (object iteration)    |
| `self.{item}.value` | Value (object iteration)       |
| `self._index`       | Zero-based iteration index     |

`self._index` exists only inside a forEach step. It counts iterations in the
order they run: array order, or the order object entries are iterated. It gives
each iteration a slug-safe identifier when the item itself is not one, such as a
file path, so each iteration can target its own behavior:

```yaml
steps:
  - name: process-${{ self._index }}
    forEach:
      item: file
      in: ${{ data.latest('repo', 'diff').attributes.files }}
    task:
      type: behavior
      behavior: processor-${{ run.id }}-${{ self._index }}
      methodName: run
      inputs:
        path: ${{ self.file }}
```

In CEL string concatenation, convert it with `string(self._index)`. An item
named `_index` shadows the index. The index follows position, not the item, so
reordering `forEach.in` gives an item a different index; scope index-based
behavior names to the run (as `run.id` does above) rather than reusing them
across runs.

### forEach.in with Data Helpers

`forEach.in` awaits async CEL expressions during expansion, so it accepts data
helpers directly. A common pattern is iterating over every instance produced by
a factory behavior:

```yaml
jobs:
  - name: process-all
    steps:
      - name: process-${{ self.instance.name }}
        forEach:
          item: instance
          in: ${{ data.findBySpec("my-factory", "instance") }}
        task:
          type: behavior
          behavior: processor
          methodName: run
          inputs:
            target: ${{ self.instance.name }}
```

Any async data helper works here — `data.findByTag()`, `data.findBySpec()`,
`data.latest()`, `data.query()`. The evaluator resolves the Promise before
walking the items.

`forEach.in` resolves when its **job starts**, before any of the job's steps
run. It cannot see data that a step in the same job writes, even one the forEach
step `dependsOn`: the collection is empty and the step is skipped
(`empty forEach`), along with every dependent whose condition is `succeeded`.
`swamp workflow validate` warns about this shape. To iterate data produced in
the same run, either:

- put the forEach step in a later job that depends on the producer's job, or
- iterate a fixed collection and skip unwanted iterations with a guard reading
  `data.latest(name, data, [key])` (a truthy guard skips).

To act on an empty fan-out, depend on the forEach step with
`condition: { type: skipped }`.

If you want a **typed boundary** between the producer of the list and the
consumer that iterates it — for shape validation, reusable sub-processes, or
independent cadence — split into a parent + child workflow and pass the list
through `task.inputs`. See
[nested-workflows.md § When to Use Nested Workflows](nested-workflows.md#when-to-use-nested-workflows)
for the full pattern.

To iterate data combined from several behaviors (tickets per owning team,
instances per VPC owner), compute the list in a behavior method and iterate its
output; don't join inside `forEach.in` or a step input. See
[joins.md](../../data/references/joins.md).

### forEach with Guards

Guard expressions can reference `self.*`, so each forEach iteration evaluates
its own guard independently. This enables partial re-execution — on resume or
re-run, completed iterations are skipped while failed or unstarted iterations
execute:

```yaml
steps:
  - name: deploy-${{ self.env }}
    forEach:
      item: env
      in: ${{ inputs.environments }}
    guard: ${{ data.latest("deploy-service", "result", [self.env]) }}
    task:
      type: behavior
      behavior: deploy-service
      methodName: deploy
      inputs:
        environment: ${{ self.env }}
    dataOutputOverrides:
      - specName: result
        vary:
          - environment
```

If `dev` and `staging` succeed but `prod` fails, re-running the workflow skips
`dev` and `staging` (their guards are truthy) and retries only `prod`.

### forEach with Concurrency Limits

By default, all forEach iterations run in parallel. Add `concurrency` to cap
simultaneous execution — useful for rate-limited APIs or resource-constrained
hosts:

```yaml
steps:
  - name: call-${{ self.target }}
    forEach:
      item: target
      in: ${{ inputs.targets }}
    concurrency: 3
    task:
      type: behavior
      behavior: api-client
      methodName: call
      inputs:
        target: ${{ self.target }}
```

With 10 targets and `concurrency: 3`, at most 3 iterations execute at once. The
remaining iterations queue until a permit is released. The limit applies to this
step's iterations only: another forEach step in the same job runs alongside
under its own limit, or under the job's (then workflow's) limit if it sets none.

A global `SWAMP_MAX_CONCURRENT_STEPS` environment variable provides a ceiling on
top: `min(local, global)` is the effective limit.

### forEach with Vary Dimensions

Use `vary` on `dataOutputOverrides` to isolate data per forEach iteration:

```yaml
steps:
  - name: deploy-${{ self.env }}
    forEach:
      item: env
      in: ${{ inputs.environments }}
    task:
      type: behavior
      behavior: my-service
      methodName: deploy
      inputs:
        environment: ${{ self.env }}
    dataOutputOverrides:
      - specName: result
        vary:
          - environment
```

Access varied data from a downstream forEach step using the iteration variable:

```yaml
steps:
  - name: check-${{ self.env }}
    forEach:
      item: env
      in: ${{ inputs.environments }}
    task:
      type: behavior
      behavior: health-checker
      methodName: check
      inputs:
        environment: ${{ self.env }}
        deployResult: ${{ data.latest('my-service', 'result', [self.env]).attributes.status }}
```

Or access a specific environment's data using workflow inputs:

```yaml
inputs:
  lastDeploy: ${{ data.latest('my-service', 'result', [inputs.environment]).attributes.status }}
```

The `vary` keys reference input key names from `task.inputs`. Each resolved
value is appended to the data name (e.g., `result-prod`, `result-dev`), giving
each iteration its own versioned storage and `latest` symlink.

## Step Task Inputs

When a step calls a method, pass inputs to the behavior:

```yaml
steps:
  - name: create-resource
    task:
      type: behavior
      behavior: my-model
      methodName: create
      inputs:
        environment: ${{ inputs.environment }}
        config:
          replicas: ${{ inputs.replicas }}
```

The `inputs` field on `behavior` tasks passes values to the behavior's input
schema, enabling dynamic configuration at workflow runtime.

## Expressions in Workflows

Behavior inputs can contain CEL expressions using `${{ <expression> }}` syntax.
To keep another service's template text literal in the same value, pass it
through with `literal()`:
`${{ inputs.env }} alert on ${{ literal('{{host.name}}') }}`. `literal()` also
carries vendor text that looks like a swamp expression, such as GitHub Actions
`${{ literal('${{ inputs.version }}') }}`, through a step's `inputs` unchanged
and without warnings. A `${{` built from `literal()` or any CEL string, such as
`${{ literal('${{') }} inputs.version }}`, also reaches the method as text: it
is never joined into an expression, even where the workflow writes the same
expression elsewhere.

### Environment Variables

Access environment variables using the `env` namespace:

```yaml
attributes:
  region: ${{ env.AWS_REGION }}
  api_key: ${{ env.API_KEY }}
```

## Workflow Run Context

Inside workflow step inputs, the `run` namespace exposes metadata about the
current workflow execution. These variables are only available at **step
execution time** — not in workflow-level fields like `description`.

| Variable           | Type                    | Description                    |
| ------------------ | ----------------------- | ------------------------------ |
| `run.id`           | string (UUID)           | Unique ID of this workflow run |
| `run.workflowId`   | string (UUID)           | Workflow definition ID         |
| `run.workflowName` | string                  | Workflow name                  |
| `run.startedAt`    | string (ISO 8601)       | Timestamp when the run started |
| `run.tags`         | `Record<string,string>` | Merged workflow + runtime tags |

The flat `workflowRunId` variable is also available (equivalent to `run.id`) for
backward compatibility with `data.query()` predicates.

`run.startedAt` is one instant for the whole run, while `now()` is read by each
step as it runs (and again on `--last-evaluated` replays). Use
`timestamp(run.startedAt)` when steps must agree on a date, `now()` for a
rolling window in a scheduled run:

```yaml
inputs:
  since: ${{ (now() - duration('72h')).format('%Y-%m-%d') }}
  runDay: ${{ timestamp(run.startedAt).format('%F') }}
```

A schedule's `trigger.inputs` can read the clock too, resolved at each fire and
recorded as the run's input; other `trigger.inputs` expressions on a scheduled
run stay as written (only webhook fires resolve them):

```yaml
trigger:
  schedule: "0 6 * * *"
  inputs:
    since: "${{ (now() - duration('24h')).format('%F') }}"
```

`format` takes strftime directives (`%Y %m %d %H %M %S %L %j %a %b %z %F %T %%`)
and an optional zone, defaulting to UTC; see
[expressions.md](../../behavior/references/expressions.md#current-time).

Use `run.id` to prevent data collisions when the same workflow runs
concurrently:

```yaml
steps:
  - name: process
    task:
      type: behavior
      behavior: my-processor
      methodName: run
      inputs:
        outputKey: "result-${{ run.id }}"
```

## Webhook Payload Context

For webhook-triggered runs, the `webhook` namespace exposes the verified request
payload. It is available **only inside `trigger.inputs`**, where expressions are
evaluated against the payload at fire time (before input validation) to map
payload fields onto named inputs.

| Variable          | Type                    | Description                                         |
| ----------------- | ----------------------- | --------------------------------------------------- |
| `webhook.body`    | unknown                 | JSON-parsed body; raw string if not JSON            |
| `webhook.headers` | `Record<string,string>` | Lowercased header names (signature header excluded) |
| `webhook.route`   | string                  | Matched webhook route (e.g. `/hooks/linear`)        |

```yaml
trigger:
  inputs:
    identifier: "${{ webhook.body.data.issue.identifier }}"
    eventType: '${{ webhook.headers["x-linear-event"] }}'
```

Guard optional payload fields with `has()` and a ternary — swamp's CEL has no
`??` operator:

```yaml
trigger:
  inputs:
    identifier: >-
      ${{ has(webhook.body.data.issue) ?
        webhook.body.data.issue.identifier : webhook.body.data.identifier }}
```

A hard reference to a missing field surfaces an error and the run does not
start. The rest of the workflow reads extracted values as normal inputs
(`${{ inputs.identifier }}`).

**Security:** Sensitive `webhook.headers` values (authentication, proxy
credentials, and headers ending in `-token` or `-secret`) are redacted before
the payload is exposed to workflow expressions. Redacted headers are omitted
entirely, so a workflow referencing one will fail on the missing field.

## Signal Payload Context

For a run a signal starts through `trigger.signal` (only under `swamp serve`),
the `signal` namespace exposes the signal. It is available **only inside
`trigger.signal.inputs`**, which maps it onto named inputs before the inputs are
validated.

| Variable         | Type   | Description                                     |
| ---------------- | ------ | ----------------------------------------------- |
| `signal.payload` | object | The signal's JSON payload                       |
| `signal.key`     | string | The trigger key                                 |
| `signal.scope`   | string | The scope sent with the signal, when it has one |

```yaml
trigger:
  signal:
    key: change-approved
    scope: change
    inputs:
      approvedBy: "${{ signal.payload.approvedBy }}"
```

The scope input (`change` here) takes the signal's scope itself; do not map it.
A payload that lacks a mapped field is refused `invalid_payload` and no run
starts, so guard optional fields with `has()` as for webhooks. A signal held for
a busy run must map too: it starts the next run if that run never takes it, at
once when serve ends that run. When a local command ends it, the held signal
waits for serve's sweep (up to 10 minutes) or the item's next signal, and with
`--continuation-sweep-interval 0` for the next signal only. Payload values are
data, never evaluated as expressions.

## Data Artifact Tracking

Workflow steps track all Data artifacts produced during execution. Each step run
includes a `dataArtifacts` array with references to created data.

### Automatic Tagging

Data created during workflow execution receives automatic tags:

| Tag        | Value               | Description                       |
| ---------- | ------------------- | --------------------------------- |
| `source`   | `step-output`       | Identifies workflow-created data  |
| `workflow` | `{workflow-name}`   | Source workflow name              |
| `step`     | `{job-name}.{step}` | Full step path                    |
| `specName` | `{spec-key}`        | Output spec name for `findBySpec` |

Note: The original `type` tag (`resource` or `file`) is preserved so that
`model.*` expressions can resolve workflow-produced data across workflows.

### Querying Workflow Data

Use CEL expressions to find data from workflows:

```yaml
# Find all workflow-produced data
allStepOutputs: ${{ data.findByTag("source", "step-output") }}

# Find all data from a specific workflow
workflowOutputs: ${{ data.findByTag("workflow", "my-deploy") }}

# Find data from a specific step
stepData: ${{ data.findByTag("step", "build.compile") }}

# Find all instances from a factory behavior's output spec
subnets: ${{ data.findBySpec("my-scanner", "subnet") }}
```
