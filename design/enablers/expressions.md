---
audience: maintainer, operator
enables: [behaviors, workflows]
last-verified: 2026-10-23 @ uncommitted
---

# Expressions

Behavior definitions and workflows are YAML files that can contain Google CEL
expressions. After parsing, swamp evaluates each expression and injects its
result into the final data structure. Expressions reference behaviors by name,
read their definitions or data, and transform the result in place (string
manipulation, concatenating array members, etc).

## Three CEL Surfaces

Swamp has three CEL surfaces:

1. **Internal**: `CelEvaluator` evaluates workflow conditions, data queries,
   `forEach` expansion, and definition evaluation. It adds swamp's own
   namespace types (`file.contents`, `data.latest`, etc.) to the baseline
   factory (`src/infrastructure/cel/cel_evaluator.ts`). It also registers
   `literal(string): string`, which returns its argument unchanged, for
   passing another service's template text through (see
   [Other Services' Template Syntax](#other-services-template-syntax)). It
   also registers the clock, `now()` and `timestamp.format()` (see
   [Clock](#clock)). The extension baseline has neither.
2. **Extension-author-facing**: `createExtensionCelEnvironment()` is the same
   factory without the swamp-internal namespace types. `MethodContext` exposes
   it as `ctx.createCelEnvironment()`, so extension methods can evaluate
   their own CEL over data the behavior already holds (e.g. selector predicates
   over a fleet of hosts). Extensions register their own functions, types, and
   operators on the returned Environment; registrations on one instance do not
   affect any other. Guide:
   `.claude/skills/swamp/references/extension/references/model/api.md`.
3. **Grant-condition**: `createGrantConditionEnvironment()` is a sealed
   environment for authorization grant conditions
   (`src/infrastructure/cel/grant_condition_environment.ts`). It declares
   explicit variables per resource kind (workflow, model, data, access, vault,
   workspace),
   `client` and a `principal.*` namespace. It sets `unlistedVariablesAreDyn: false`, so
   references to undeclared fields fail at write-time validation. It has no
   I/O receivers (`data.*`, `file.*`, `vault.*`, `env.*`), no extension
   registrations, and no host functions beyond the arithmetic baseline. The
   seal is permanent: conditions are deterministic pure functions over
   (resource fields, principal context). The variable list lives in
   `src/domain/access/condition_fields.ts`, shared with the runtime evaluator
   in `policy_snapshot_loader.ts`; how a condition on a field a resource does
   not carry is decided is in `design/enablers/access-control.md`. There is
   no clock either, so a decision never depends on when it is made.

All three share the arithmetic overloads from `registerArithmeticOverloads()`
(bigint/double mixes), so arithmetic evaluates the same on every surface. They
differ in which variables and receiver methods are visible.

`CelEvaluator` hands back plain values, not cel-js's own types
(`coerceBigInts` in `src/infrastructure/cel/cel_evaluator.ts`, following CEL's
JSON mapping): `int` and `uint` become numbers within the safe-integer range
(bigint beyond it), a timestamp its ISO 8601 string, a duration its CEL string
(`90s`, `-1.5s`), bytes a base64 string, and an optional its value or null — at
any depth in a list or map.

## Clock

Workflow and behavior-definition expressions can read the current time
(`src/domain/expressions/cel_clock.ts`):

- `now()` returns a timestamp. Used bare, it renders as its ISO 8601 / RFC 3339
  string, the form most APIs take for a `since` argument.
- An offset is cel-js timestamp arithmetic: `now() - duration('72h')`. A
  duration string has no day unit, so three days is `72h`. The getters
  (`getFullYear()`, `getHours(tz)` and the rest) work on any timestamp.
- `timestamp.format(layout)` and `timestamp.format(layout, tz)` format a
  timestamp with a strict strftime subset: `%Y %m %d %H %M %S %L`
  (milliseconds) `%j %a %b %z %F` (`%Y-%m-%d`) `%T` (`%H:%M:%S`) and `%%`.
  Other text is copied as written. An unsupported directive or a lone
  trailing `%` fails the evaluation and names it, rather than printing a value
  nobody asked for. The zone defaults to UTC. A zone argument is an IANA name
  or a fixed offset such as `+05:30`, the forms the cel-js getters accept, and
  an unknown zone fails naming it. `%z` is the zone's offset at that instant,
  with seconds for historical offsets that have them.

  strftime is used rather than Go's reference layout (`2006-01-02`, Sprig and
  Argo) or LDML tokens (`yyyy-MM-dd`). It is the layout the shell `date`
  command, Ansible, Jinja and Python use, and it has no trap like LDML's
  `YYYY`/`DD` (week-year and day-of-year), which reads right for most of a
  year.

A clock read is a **runtime expression**, like `vault` and `env`
(`containsClockExpression`): any expression with a free `now()` call. Workflow
evaluation, the definition pass and the persisted evaluated caches keep it as
raw `${{ }}`, and it is evaluated when the step or method runs. So
`swamp workflow evaluate` shows it unresolved, and a `--last-evaluated` replay
reads the clock again instead of the time the cache was written. Guards and
assert predicates already evaluate at step time. `swamp workflow evaluate`
expands a `forEach` itself, so it leaves one whose `in` reads the clock
unexpanded, to expand when the step runs. A scheduled fire resolves a clock
read in `trigger.inputs` at fire time (see `design/primitives/workflows.md`,
Trigger Inputs).

Each evaluation reads its own instant, so two steps of one run can straddle a
date boundary. `run.startedAt` is the run's fixed instant:
`timestamp(run.startedAt).format('%F')` agrees across every step of a run.

The clock is absent from grant conditions (above), `swamp data query`
predicates and workflow-run filters. Those decide over stored records, and a
result that depended on when it was asked could not be reproduced.

A sensitive field still treats a clock expression as a constant: a layout
copies its text, so `now().format('hunter2')` would store a cleartext secret,
and the field refuses it as it refuses `literal('hunter2')`.

## Behavior Data

The `model` namespace is keyed by both definition name and definition id
(`context.model[name]` and `context.model[id]`). It exposes
`definition.{id,name,version,tags,globalArguments,inputs}` through dot notation
(`src/domain/expressions/expression_evaluation_service.ts`; `ModelData` in
`src/domain/expressions/model_resolver.ts`).

Control-plane behaviors (`CONTROL_PLANE_MODEL_TYPES`: grants, groups, server and
enrollment tokens, workers, leases, dispatches, fleet probes) are left out of
`model` and are never returned by any `data.*` function: the data namespace
passes them to `DataQueryService` as `excludeModelTypes`, which drops them
before the predicate, the limit or a `select` projection runs. Only
`workers.connected()` reads worker state (swamp-club#2756; see "Control-plane
records" in [access control](access-control.md#control-plane-records)).

## Examples

The expression's result is inserted into the data structure. Given this
definition:

```yaml
id: 0bc79a8f-d9d2-4ec5-a37f-8d88bbb3ee27
name: foo
version: 1
tags: {}
globalArguments:
  message: "I like cheese"
```

Another definition can read its message global argument:

```yaml
id: 0bc79a8f-d9d2-4ec5-a37f-8d88bbb3ee27
name: bar
version: 1
tags: {}
globalArguments:
  message: ${{ model.foo.definition.globalArguments.message }}
```

Or the same behavior's data output:

```yaml
id: 0bc79a8f-d9d2-4ec5-a37f-8d88bbb3ee27
name: baz
version: 1
tags: {}
globalArguments:
  message: ${{ data.latest('foo', 'result').attributes.message }}
```

`data.latest()` is a shortcut for a `data.query()` call. The general primitive,
`data.query('<CEL predicate>')`, takes any predicate over the queryable fields.
Use it when a shortcut is not enough. Examples are a multi-field predicate,
a projection, tag filters beyond a single key, or history beyond a single
version. [data-query.md](./data-query.md) covers the primitive, the full field
set, and the shortcut mapping table.

`self` refers to your own behavior (`id`, `name`, `version`, `tags`,
`globalArguments`). Inside a forEach step it also carries the iteration variable
and `self._index`, the zero-based iteration index in the order the iterations
run (array order, or object entry order). The index gives each iteration a
slug-safe identifier, such as a per-iteration behavior name, when the item is
not one. It follows position, not the item, so names built from it should be
scoped to a run. An iteration variable named `_index` shadows it.

A behavior can also be referenced by its uuid instead of its name. There is no
`workflow.*` namespace; workflows are not addressable from expressions.

## Workers Namespace

The `workers` namespace has helpers for querying workers eligible for dispatch.
It is available wherever `data.*` is: behavior globalArguments, workflow step
inputs, and forEach.in expressions.

### `workers.connected()`

Returns worker data records whose status is not `disconnected`. This is the
standard query for fleet fan-out workflows:

```yaml
steps:
  - name: scan-${{ self.worker.attributes.name }}
    forEach:
      item: worker
      in: "${{ workers.connected() }}"
    target: "${{ self.worker.attributes.name }}"
    task:
      model: fleet-scanner
      method: scan
```

Internally equivalent to:

```
data.query('modelType == "swamp/worker" && name == "state-main" && attributes.status != "disconnected"')
```

It exists because `data.query('modelType == "swamp/worker"')` includes
disconnected workers. Fan-out would then create steps for unavailable workers
that queue until `queueTimeout` expires.

## Input Access

Behavior and workflow definitions can declare inputs (variables/parameters) as
JsonSchema. CEL expressions read them.

**Behavior Inputs:** Within a behavior definition:

```yaml
globalArguments:
  message: ${{ inputs.someParameter }}
```

**Workflow Inputs:** Within a workflow definition:

```yaml
globalArguments:
  message: ${{ inputs.someWorkflowParameter }}
```

Another behavior's declared inputs schema is visible as
`model.foo.definition.inputs`. Input values are not readable across behaviors or
workflows.

Inputs can be required or optional (set in JsonSchema). They give dynamic
configuration without editing definition files.

## Workflow Run Context

In workflow step inputs, the `run` namespace holds metadata about the current
workflow execution. It exists only at step execution time, not in
workflow-level fields like `description`.

| Field              | Type                     | Description                      |
| ------------------ | ------------------------ | -------------------------------- |
| `run.id`           | string (UUID)            | Unique ID of this workflow run   |
| `run.workflowId`   | string (UUID)            | Workflow definition ID           |
| `run.workflowName` | string                   | Workflow name                    |
| `run.startedAt`    | string (ISO 8601)        | Timestamp when the run started   |
| `run.tags`         | `Record<string,string>`  | Merged workflow + runtime tags   |
| `run.initiatedBy`  | string (optional)        | Identity that triggered the run  |
| `run.inputs`       | `Record<string,unknown>` | Input values provided to the run |

The flat `workflowRunId` variable equals `run.id`. It remains for backward
compatibility with `data.query()` predicates.

## Step Output Context

In workflow step inputs, the `steps` namespace holds results from completed
upstream steps.

| Field                  | Type                     | Description                                    |
| ---------------------- | ------------------------ | ---------------------------------------------- |
| `steps.<name>.status`  | string                   | Step status (`succeeded`, `failed`, `skipped`) |
| `steps.<name>.outputs` | `Record<string,unknown>` | Resource attributes from method steps          |

Only completed steps are visible. A method step's outputs are the
attributes of every JSON resource it wrote, merged into one flat record in
write order; on a name clash the later one wins. For one specific instance, use
`data.latest("<model>", "<instance>")`. Non-JSON resources and file outputs add
nothing, and steps with no resource attributes have no outputs.

The run record never stores output values. Resource attributes are stripped so
its size doesn't depend on the data steps write. A live run takes outputs from
each step's full output before stripping. A resumed run, a parent reading a
child run, and `swamp workflow history get --json` / `swamp workflow history
outputs` load them from the datastore through the run's resource references.
A local `swamp workflow run` or `resume` does the same for its completed
summary, the Data produced box and `--json`, only after the run is saved;
`-q` leaves attributes out of the box. A run over serve adds them for each
attached client at send time, from the live run so its secrets stay masked,
reading each record once per run and leaving out each resource that client may
not read as data; the buffered event every client shares carries none, and an
event its attributes would push past one WebSocket frame is sent name-only.
These reads are best-effort: ephemeral-lifetime data, garbage-collected versions
and an uncached remote datastore yield no outputs. The readers keep stored
references and source metadata. The CEL adapter presents an own-namespace tagged
field as a `Secret`, including live, reconstructed and child outputs. No value is
loaded before delivery. Authorization failure stops evaluation before its result
is used; malformed tags or references fail with `secret_reference_invalid`.
History shows stored references. See [typed secrets](./typed-secrets.md) Section 6.1.
Over `swamp serve`, history includes only outputs of behaviors the caller may
read as data.

The `steps` namespace exists only once the run does. Like `run.*`, expressions
reading it stay raw during workflow evaluation and resolve at step execution
time. Evaluating them at run start would fail the whole run with
`Unknown variable: steps`.

Outputs cross one level of workflow nesting. When a parent step invokes a child
workflow, the outputs of the child's succeeded method steps are available
as `steps.<parent-step>.outputs.<child-step>.<attr>`. The parent step records
the child's workflow and run ids, not the values. Multi-level nesting
(grandchild workflows) does not propagate outputs.

## Webhook Payload Context

For webhook-triggered runs, the `webhook` namespace holds the verified request
payload. It is available **only inside a workflow's `trigger.inputs`**, which
is evaluated against the payload at fire time, before input validation, to map
payload fields onto named inputs.

| Field             | Type                    | Description                                         |
| ----------------- | ----------------------- | --------------------------------------------------- |
| `webhook.body`    | unknown                 | JSON-parsed body; raw string if not JSON            |
| `webhook.headers` | `Record<string,string>` | Lowercased header names (signature header excluded) |
| `webhook.route`   | string                  | Matched webhook route (e.g. `/hooks/linear`)        |

```yaml
trigger:
  inputs:
    identifier: "${{ webhook.body.data.issue.identifier }}"
```

swamp's CEL has no `??` operator. Guard optional payload fields with the
`has()` macro and a ternary: `has(x.y) ? x.y : fallback`. A hard reference to a
missing field is an error and the run does not start. Sensitive headers
(authentication, proxy credentials, and names ending in `-token` or `-secret`)
are removed before expressions see the payload, so a reference to one fails as
a missing field. Full walkthrough: `design/primitives/workflows.md`.

**Run-scoped resource keys:** use `run.id` to avoid collisions when the same
workflow runs concurrently:

```yaml
steps:
  - name: filter-vms
    task:
      type: model_method
      modelIdOrName: fleet-scanner
      methodName: filter
      inputs:
        outputKey: "filtered-vms-${{ run.id }}"

  - name: reboot-gate
    dependsOn: [filter-vms]
    task:
      type: model_method
      modelIdOrName: fleet-manager
      methodName: check_kernel
      inputs:
        vmListKey: "filtered-vms-${{ run.id }}"
```

## Data Versioning

Data is immutable and versioned. The shortcuts below cover common reads. Each
is a convenience form of `data.query()` (mapping in
[data-query.md](./data-query.md)). Prefer one when it fits:
`data.latest("m", "n")` reads more clearly than the predicate.

These accessors read from disk on every call, so they always reflect the
latest local on-disk state, with no cache of their own to go stale. The
`model.*.resource` and `model.*.file` patterns are **deprecated** and will be
removed in a future release.

Data carries a `modelName` tag that records the behavior's name at write time
and is not updated when a behavior instance is renamed (same id, new name). So
for a name with no namespace prefix, `data.latest()`, `data.version()`,
`data.listVersions()` and `data.findBySpec()` match the tag and also read the
data of the definition with that name by type and id, and data written before
the rename is still returned (swamp-club#3029). Namespaced (`ns:`) and wildcard
(`*:`) names match the tag only. `data.listVersions()` is synchronous, so in the
lightweight context — used when an expression reads no `model.*` or `file.*`
namespace — it relies on async evaluation having resolved the definition first.
That covers a behavior name written as a literal. A name computed at runtime, or
a call on the synchronous evaluation path, matches the tag only there.

### data.latest(modelName, dataName)

Returns the latest version of a behavior's data artifact:

```yaml
globalArguments:
  result: ${{ data.latest('my-model', 'output').attributes.value }}
```

For `application/json` resources, `.content` is the same parsed object as
`.attributes`, so both work:

```yaml
inputs:
  # These are equivalent for JSON resources:
  via_attributes: ${{ data.latest('shell-runner', 'result').attributes.stdout }}
  via_content: ${{ data.latest('shell-runner', 'result').content.stdout }}
```

For non-JSON content types (e.g. `text/plain`), `.content` is the raw text
string.

`.path` is the local filesystem path of the version's stored content file. It
replaces the deprecated `model.<name>.file.<spec>.<instance>.path`:

```yaml
methods:
  execute:
    arguments:
      run: "wc -l ${{ data.latest('r-lab', 'table').path }}"
```

It works for any data type (a resource's `.path` is its stored JSON file). It
is `""` for ephemeral data, for records from another namespace in a shared
datastore, and when the file cannot be made local. On a lazy-hydration
datastore, `data.latest()` and `data.version()` download it first, or again
when the local copy is shorter than the record (another host appended to it;
see `datastores.md`, "Content-ensuring step"). The model map's
`model.<name>.resource` and `.file` and `file.contents()` read the cache
synchronously; the context downloads what an expression reads through them
before evaluating it ("Expression reads" in `datastores.md`). The path is
on the host evaluating the expression, not a remote worker. A run replayed with
`--last-evaluated` reuses the path as it was resolved. Select the `.path`
field instead of passing a whole record into an input.

### data.version(modelName, dataName, version)

Returns a specific version of a data artifact:

```yaml
globalArguments:
  # Get version 1 specifically
  oldResult: ${{ data.version('my-model', 'output', 1).attributes.value }}
  # Get version 3
  result: ${{ data.version('my-model', 'output', 3).attributes.value }}
  # Get the version before the latest
  previous: ${{ data.version('my-model', 'output', data.latest('my-model', 'output').version - 1).attributes.value }}
```

A record's `version` field, and each element of `data.listVersions()`, is a CEL
`double`, so `version` takes an `int` or a whole-number `double`. A fractional
version is an evaluation error.

### data.listVersions(modelName, dataName)

Returns a data artifact's version numbers in ascending order (oldest first):

```yaml
globalArguments:
  # Get all available versions
  versions: ${{ data.listVersions('my-model', 'output') }}
  # Use with size() to count versions
  versionCount: ${{ size(data.listVersions('my-model', 'output')) }}
```

### Vary Dimensions

Data stored with `vary` dimensions (see
[Workflows](../primitives/workflows.md)) gets a composite data name per
dimension value. To read it, pass a list of dimension values to the 3-argument
form of `data.latest()`, `data.version()`, or `data.listVersions()`. In a
forEach step, the iteration variable picks the right environment's data:

```yaml
# Dynamic access via forEach variable:
inputs:
  scanResult: ${{ data.latest('scanner', 'result', [self.env]).attributes.count }}

# Dynamic access via workflow input:
inputs:
  scanResult: ${{ data.latest('scanner', 'result', [inputs.environment]).attributes.count }}

# Version access with vary dimensions:
inputs:
  oldResult: ${{ data.version('scanner', 'result', [inputs.environment], 1).attributes.count }}

# List versions for a specific dimension:
inputs:
  versions: ${{ data.listVersions('scanner', 'result', [inputs.environment]) }}
```

The 2-argument forms still work for data stored without vary dimensions.

### Cross-Namespace Queries

Point-lookup helpers accept a `namespace:model-name` prefix (`infra:scanner`,
`*:scanner`). `data.query()` filters by the `ns` field. Syntax and examples:
[data-query.md § Cross-namespace queries](./data-query.md#cross-namespace-queries-giga-swamp-phase-4).

### Combined Example

```yaml
globalArguments:
  # Get latest result
  current: ${{ data.latest('processor', 'result').attributes.value }}
  # Get the first result ever produced
  original: ${{ data.version('processor', 'result', 1).attributes.value }}
  # Check how many versions exist
  historySize: ${{ size(data.listVersions('processor', 'result')) }}
```

### Null-safe Optional Access (.?)

`data.latest()` and `data.version()` return `null` when the named instance
doesn't exist. Chain through a possibly-null result with `.?` and supply a
default with `.orValue()`. Syntax and examples:
[data-query.md § Null-safe access](./data-query.md#null-safe-access-).

Use `.?` when the data might not exist yet, such as a prior cycle's output on
the first cycle of a rework loop. Use regular `.` when the data must exist and
a missing result is a bug that should fail loudly.

### data.findBySpec(modelName, specName)

Returns all of a behavior's data records that match an output spec name. Close
to `data.query('modelName == "..." && specName == "..."')`, but it also finds
data written before the behavior instance was renamed (see above). Often used in
`task.inputs` or `forEach.in` to iterate over variable-length output.

```yaml
# Iterate over every episode produced by the dedup-model:
- name: download-${{ self.ep.name }}
  forEach:
    item: ep
    in: ${{ data.findBySpec("dedup-model", "episode") }}
  task:
    type: model_method
    modelIdOrName: transmission
    methodName: add
    inputs:
      uri: ${{ self.ep.magnet }}
```

During forEach expansion, `self.*` resolves in any task field: the step
`name`, behavior targets (`modelIdOrName`, `modelName`, `methodName`), workflow
targets (`workflowIdOrName`), `inputs`, and shell `args`. So a forEach step can
pick a different target per iteration:

Every
workflow pass takes its evaluator from one seam,
`ExpressionEvaluationService.passEvaluatorFor`, so a sentinel bound into a pass
reads as a `Secret` and a `Secret` result leaves as a sentinel issued into the
run's bag. A `forEach` item that holds a secret is such a sentinel, and a name
template that reads it names the iteration `sensitive-<index>`. The passes
that evaluate synchronously (step names, the `self.*` resolution above) run
the pass evaluator's `prepare` first, the authorization step for the
sensitive-field references they can read; a secret refusal in a name fails the
expansion rather than falling back to a suffixed raw name. See
[typed-secrets](./typed-secrets.md) Sections 3.4 and 5. `data.query()`
predicates and projections read tagged fields as Secrets too (typed-secrets
4.3, Section 6.2): a predicate cannot operate on one, a projection may return
one, and a refusal fails the query rather than dropping the row.

```yaml
# Fan out across region-specific behavior instances:
- name: summary-${{ self.region }}
  forEach:
    item: region
    in: ${{ inputs.regions }}
  task:
    type: model_method
    modelIdOrName: aws-alarms-${{ self.region }}
    methodName: get_summary
    inputs:
      historyHours: 24
```

```yaml
# Each wave item selects which workflow implementation to run:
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

In every field, each `${{ }}` expression that can be evaluated against the
per-iteration context is resolved. `vault.*`/`env.*` and step-output/`data.*`
references wait for their later runtime/execution stages.

Results are not run-scoped: `findBySpec` returns every matching record in
the catalog. To scope to the current run, add a `workflowRunId` predicate via
`data.query()`.

If different workflow steps invoke the same behavior and write the same
spec/instance name, each step's output is a distinct record with its own latest
version. Step A's latest and step B's latest are both returned, and the older
one reports `isLatest: false`. `data.query()`, `data.latest()` and
`context.readModelData()` return only the newest. A standalone method-run
write to the same data name demotes all prior step outputs.

### data.findByTag(tagKey, tagValue)

Returns all data records, across all behaviors, with a matching tag. Shortcut
for `data.query('tags.key == "value"')`. Not run-scoped: it always returns all
matching data globally.

```yaml
# Find all data tagged with env=prod across all behaviors:
inputs:
  prodData: ${{ data.findByTag("env", "prod") }}
```

### data.query(predicate, select?)

`data.query()` takes a CEL predicate over every queryable field (full set in
[data-query.md](./data-query.md)) and an optional `select` projection:

```yaml
# Every failed resource for a behavior tagged with env=prod:
inputs:
  failures: ${{ data.query('modelName == "scanner" && dataType == "resource" && tags.env == "prod" && attributes.status == "failed"') }}

# Project specific fields out of every result across all behaviors:
inputs:
  manifest: ${{ data.query('tags.role == "manifest"', '{"name": name, "version": version, "at": createdAt}') }}
```

Its results have the same `DataRecord[]` shape as the shortcuts and can be
used the same way.

### data.lifecycleState(modelName)

A behavior's lifecycle state (see [lifecycles](lifecycles.md)):

- the latest `_lifecycle` record's `state`;
- the lifecycle's `initial` state before the first transition, so a check for
  the initial state needs no `null` case;
- `null` when the behavior's type declares no lifecycle, and an evaluation
  error naming the behavior and its type when that type cannot be loaded (its
  extension is not installed), since `null` would claim it has none;
- an evaluation error naming the record when it cannot be read, never a
  guessed state;
- the gate's `lifecycle_changed` refusal, as an evaluation error, for a record
  the gate would refuse: a state the lifecycle no longer has, or a record
  written by a different lifecycle, so a guard never branches on a state the
  gate refuses as changed. A lost transition is still the gate's to refuse: the
  function returns the state before it.

```yaml
steps:
  - name: plan
    guard: ${{ data.lifecycleState('change') != 'draft' }}  # skip once planned
```

The argument is a definition name in this repository, as for a plain
`data.latest()` name; an id, a `namespace:` or `*:` name and an unknown name are
errors. A name that several behaviors share across types resolves to the first
one found, as the gate and `behavior get` resolve it. Unlike `data.latest()`, it
finds behaviors made by direct type execution, which carry lifecycles too;
control-plane behaviors are not found. It reads only when an expression calls
it, one `_lifecycle` read per call, so building either expression context and
evaluating expressions that do not call it read nothing more. It is
asynchronous, like `data.latest`, so the synchronous evaluator (for example
`forEach.in`) refuses it. Expression analysis treats it as `data.latest`:
serve's step-target authorization counts `data.lifecycleState('x')` as a read of
`x`'s data, and it orders a step after the steps that run `x`.

### Step-output deferral in workflows

All `data.*` functions (`data.latest`, `data.version`, `data.listVersions`,
`data.findBySpec`, `data.query`, `data.findByTag`, `data.lifecycleState`) are
step-output dependencies. In workflow step `task.inputs` and assert step
`task.message`, they are **deferred** past workflow evaluation and resolve at
step execution time, after upstream steps have written their data. So step 1 can
produce ephemeral data that step 2 reads via `data.findBySpec()` or
`data.query()`, and assert steps can put prior-step data in their failure
messages.

A guard or assert predicate is a predicate destination: a result
that holds a secret is refused with `secret_destination_refused` before any
load, while a comparison to `null` decides as before. An assert message's
expressions evaluate through the typed evaluator, so a secret leaves as a
sentinel the run masks as `***`, and nothing is loaded for the message
(typed-secrets Phase 4.1).

`--last-evaluated` keeps this: deferred expressions are saved as raw `${{ }}`
in the evaluated workflow and resolved at step execution time against the
current data store.

### Task-target deferral

A step's **task target** names what it executes: `task.modelIdOrName`,
`task.modelName` in the direct-execution form, or `task.workflowIdOrName` on a
nested workflow step. A target, and with it the values of `task.definitionTags`
that are set while the target is created, defers for either of two independent
reasons:

- **It reads step output.** The data it names does not exist at run start,
  which is also why `task.inputs` defers. A driver step that picks the next
  workflow from a record an earlier step wrote needs this (swamp-club#2351).
  Evaluated at run start, the target silently took its `orValue` fallback or a
  previous run's value.
- **Its step has a guard.** A guarded step may not run. Resolving a target for
  a step that will skip caused swamp-club#2304: an empty result failed
  `StepTask` validation while the evaluated workflow was rebuilt. The run died
  before any step executed and no run was recorded, so there was nothing to
  inspect.

An unguarded target with no step-output dependency still resolves at run start.
Deferring it gains nothing for a step that will run, so a mistyped name keeps
failing where the error is cheapest.

Deferral is decided per path, but substitution is keyed on the raw expression
text, and two fields can carry the same expression. So every path deferred at
run start is recorded and skipped during substitution: task targets, guards,
task inputs and assert messages that read step output, and on the run path
`trigger.inputs`.
Otherwise the same text evaluated in another field lands in the deferred one. A
plain step's value silently undoes a guarded step's deferred target, a guard
becomes a boolean and fails workflow validation before any step runs, and a
task input reading an earlier step's output gets the previous run's value.

Deferred targets are resolved in `executeModelMethod` and `runWorkflowStep`,
after the guard decides. `runStep` returns early on a guarded skip and reaches
neither, so a step that does not run never resolves its target. A target that
interpolates a deferred expression into literal text
(`stage-${{ data.latest(...) }}`) is resolved one expression at a time. Only
author-written expressions are evaluated; template text from a data record
stays literal.

`swamp workflow evaluate` applies the same rule (`createTaskTargetDeferral`),
so the evaluated cache that `--last-evaluated` replays leaves the same targets
raw as a fresh run.

`task.methodName` and `task.modelType` are not task targets and still resolve
at run start.

## Definition Evaluation

The CLI and workflow paths share one pass over a behavior definition
(`evaluateDefinitionExpressions`, `src/domain/expressions/`). Vault, `env`,
clock and deferred references are left for the runtime pass.

`env` is the process environment minus every swamp credential, matched
case-insensitively (`buildEnvContext`,
`src/domain/expressions/model_resolver.ts`), because `env.*` values land in
persisted model output: `SWAMP_API_KEY`, `SWAMP_SIGNIN_TOKEN`,
`SWAMP_OAUTH_CLIENT_SECRET`, `SWAMP_SERVER_TOKEN`, `SWAMP_WORKER_TOKEN`,
`SWAMP_SERVE_EXTRA_HEADERS`, `SWAMP_DASHBOARD_HUB_TOKEN` and
`SWAMP_NESTED_GATE_PASS` (`CREDENTIAL_ENV_NAMES`,
`src/domain/auth/credential_env.ts`). `integration/credential_env_rules_test.ts`
fails until a new secret-looking variable is classified. Paths to credential
files stay readable. What child processes inherit is a separate rule
([remote execution](remote-execution.md#method-to-child-env-scrubbing-third-boundary)).

**Global arguments are evaluated first.** Everything else is then evaluated with
`self.globalArguments` bound to the result, so a method argument that reads
`self.globalArguments.X` gets X's value, not its source text. A global argument
that could not be evaluated, or that is a runtime reference, keeps its raw
text there. A copied runtime reference is still resolved by the runtime pass,
since its text is author-written. A global argument that reads another global
argument sees the earlier expression text or the evaluated value; a secret
remains a `Secret` when rebound into CEL.

**Evaluation is lenient across the definition, strict for the method being
run.** The pass covers every method's arguments, but a method must not fail
because another method references an input only that method is given (the
factory `delete` case). So an expression that throws, or that reads
`model.<name>.resource`/`file` data that does not exist yet, is left in place
and recorded with its reason. Before a method runs, after `--input` or step
`inputs:` overrides are applied, `assertMethodArgumentsEvaluated` checks that
method's arguments. If one still holds a recorded failure, the run fails with
the original CEL message and the argument path, rather than handing the method
`${{ ... }}` text. Global arguments the method reads directly are guarded
lazily by the Proxy on `context.globalArgs`.

**The runtime pass is scoped to the method being run.** It resolves the `vault`,
`env` and clock references of the global arguments and of the invoked method's
arguments only (`resolveRuntimeExpressionsInDefinition` with its `methodName`,
the paths `isDeliveredWithMethod` accepts). Another method's are left as
authored, and nothing is substituted into them: a reference there is neither
checked, loaded nor failed on, as its failed definition-pass expressions are
never asserted, so the factory `delete` runs without the secret its `create`
named. `swamp behavior validate --method` evaluates the same scope, so it
predicts the run it names.

The static validation that a workflow step runs before evaluation is scoped
the same way, and so is `validate --method`. The `Method arguments`,
`Expression paths` and `Secret usage` items, and the template-syntax scan,
read the global arguments and the selected method's arguments only
(`ModelValidationOptions.method`). So a step and `swamp behavior run` agree on
whether a method can run, whatever another method holds (swamp-club#3726). A
method the type does not define leaves validation unscoped, and `validate`
without `--method` still checks every method, so it remains the strictest
gate.

Text is classified only after evaluation fails, so a misclassification can
never stop an expression that evaluates. Two kinds of failure are left in place
without being recorded. The first is text that is not valid CEL, which is prose.
The second is CEL written for another templating system, such as a GitHub
Actions file a shell behavior writes. An expression counts as swamp's only when
every free root identifier is a swamp namespace bound in this evaluation, and
every `inputs.X` names an input the definition declares
(`isSwampExpression`). So `${{ github.sha }}` is not swamp's, and neither is
`${{ steps.build.outputs.sha }}` outside a workflow. `${{ inputs.version }}` is
not swamp's in a definition that declares no `version` input, but a declared
input with no value is. Both kinds keep passing through to the method as
literal text.

`vault.get(vaultName, secretKey)` is a CEL function returning a reference-only
`Secret`. Its source is normalized with AST-based call analysis before evaluation. An unquoted argument with no `.` is
used verbatim as a literal name: `t` and `KEY` in `${{ vault.get(t, KEY) }}` are
names, not free identifiers, and the expression is swamp's. An unquoted argument
holding a `.` is evaluated as CEL. `inputs.vaultName` keeps its roots and is
judged like any other reference. One that reads nothing swamp provides, such as
`db.password` or `github.repo`, fails that evaluation rather than passing
through, so it does not make the expression another system's: `swamp behavior
validate` reports it as an `Expression paths` error that says to quote the name
(`unresolvableVaultArguments`). The normalizer, the classifier and the vault
reference extractor all decide literal versus evaluated through
`isDynamicVaultArgument`
(`src/domain/expressions/vault_reference_extractor.ts`).

An expression that reads the `vault` namespace is never another templating
system's text, whatever else it reads. The runtime pass resolves every such
expression and then evaluates it, so `${{ vault.get(t, KEY) + github.sha }}`
fails on `github` rather than reaching the method as written
(`isForeignExpression`). `swamp behavior validate` reports the other root as an
`Expression paths` error (`foreignRootsBesideVault`), and the global-argument
guards keep the value guarded. `isSwampExpression` is unchanged: it still
answers whether every root is swamp's.

The guard on global arguments has no single evaluation in view: it runs after
the pass, possibly on a remote worker that never saw the definition's `inputs`.
The Proxy on `context.globalArgs`, the schema check and argument merge that skip
unresolved global arguments, and the pre-flight argument filter all use
`containsSwampExpression` (`src/domain/expressions/swamp_namespaces.ts`). It
judges each `${{ ... }}` with `isForeignExpression`: the text parses, and is not
swamp's under `WIDEST_SWAMP_SCOPE`, where every namespace counts as bound and
every input as declared. Widening a scope can only turn "not swamp's" into
"swamp's", so everything a definition pass records as a failure stays guarded.
Text that does not parse is never foreign; that covers a malformed swamp
expression, such as one whose string never closes. Only text no swamp
evaluation could own, such as `${{ github.sha }}`, reaches the method as a
value. Text in a swamp namespace, such as GitHub's `${{ inputs.version }}` or
`${{ steps.build.outputs.sha }}`, stays guarded in a global argument because
swamp cannot tell it from its own.

**Workflow step arguments pass through known foreign roots only.** Workflow
evaluation is strict: an expression that throws fails the run before any step
starts (`WorkflowExpressionEvaluator`,
`src/domain/workflows/expression_evaluators.ts`). The one exception is another
templating system's text nested in a step's task `inputs` or `globalArgs`,
such as `env: { SHA: "${{ github.sha }}" }` (swamp-club#2528). Such an
expression is left raw, and reaches the method as literal text, when all of
these hold:

- `isForeignExpression` holds.
- It fails on a known foreign root: CEL reported an unknown variable that is
  on the list below (`failedOnForeignRoot`).
- Every root swamp does not bind is on that list (`unlistedForeignRoots`
  returns none). CEL stops at the first unknown name, so the failing root
  alone says nothing about the others: `${{ github.sha + nonexistent.x }}`
  fails on `github`, and still fails the run. The run's error names the
  unlisted root, `Unknown variable: nonexistent`
  (`unlistedForeignRootError`), with CEL's own error as its cause.

The known foreign roots are the GitHub Actions contexts swamp does not bind
itself, and the Gitea and Forgejo equivalents of `github`:

`github`, `gitea`, `forgejo`, `matrix`, `secrets`, `vars`, `needs`, `runner`,
`job`, `jobs`, `strategy`

The list is the `KNOWN_FOREIGN_ROOTS` constant in
`src/domain/expressions/swamp_namespaces.ts`, and that constant is the only
place it lives. A root is added by changing the constant, with a test, and
this section. It is not configurable.

Any other root fails as any expression does. `${{ nonexistent.variable }}`
fails the run with `Unknown variable: nonexistent` (swamp-club#3400): a root
swamp has never heard of is far more likely a typo or a mistake than another
system's text. An author who does mean such text for another system writes it
with `literal()`, in a step's `inputs` or a direct step's `globalArgs`. In
`globalArgs` the produced text is saved in the step's auto-definition, inside
a `literal()` call of its own, and must be another system's text (see
[Position and Value Provenance](#position-and-value-provenance)).

Those systems name things with hyphens and have no subtraction, so the check
for unlisted roots reads a hyphen in a member chain on a known foreign root,
written with no spaces, as part of the name. `${{ matrix.node-version }}`
passes through, although CEL parses it as `matrix.node - version`. The run
still evaluates the text as CEL parses it, so a hyphen that leaves a swamp
namespace or a word starting with a digit on one side still fails:
`${{ needs.build-env.outputs.url }}` reads `env`, and
`${{ matrix.node-18x }}` does not parse. Write such text with `literal()`.

Any other error still fails: in
`${{ has(inputs.cache) ? data.latest("m", "d") : github.sha }}`, a datastore
error from `data.latest` surfaces instead of turning the expression into
literal text. Text in a swamp namespace, such as GitHub's
`${{ inputs.version }}` or `${{ steps.build.outputs.sha }}`, is still
evaluated as swamp's.

Step inputs are evaluated again when the step runs (`evaluateDataPair` and
`evaluateDataTracked`, `src/domain/expressions/expression_evaluation_service.ts`).
Those two calls opt in to the same rule with `"passThrough"`, so text deferred
past run start, and text a nested workflow receives as an input value, is
handled the same way. Every other caller of that pass keeps the default,
`"fail"`. A direct step's `globalArgs`, and the `inputs` routed to them, are
not evaluated by that pass: they become its definition's global arguments.
Before the definition is built, the step fails any authored argument that
still reads an unlisted root (`assertNoUnlistedForeignArguments`,
`src/domain/workflows/execution_service.ts`), with the same
`Unknown variable` error. That check reads the roots as written, so for an
expression deferred past run start it also fails a root in a branch that
would not have been evaluated.

Model definitions keep the looser rule above: `swamp behavior run` on a
definition holding `${{ nonexistent.variable }}` passes it through
(swamp-club#2491). A definition is often a file for another system, written
whole; a workflow step argument is a value handed to a method. The guard on
global arguments judges by the definitions rule, so it accepts everything
workflow evaluation passes through.

Everywhere else in a workflow the text still fails, at run start or when the
step runs: where a task names what it runs (`modelIdOrName`, `modelName`,
`modelType`, `methodName`, `workflowIdOrName`), in a whole-field `inputs` or
`globalArgs` expression, which must evaluate to a record, in step placement
(`target`, `labels`, `platform`), and outside tasks.

Two reports cover text that is passed through. `swamp workflow validate`
warns `Template syntax passed through in job '<job>' step '<step>'` for each
occurrence in step arguments (`findForeignTaskText`). `swamp workflow run` and
`swamp workflow resume` log a warning for each occurrence in step arguments
that run-start evaluation spliced no value over, naming the workflow, job,
step, argument path and text. That covers text the evaluator left raw, and
text it deferred to step time because the expression also reads `self.*`,
`steps.*` or step output, such as `${{ self.host + matrix.os }}`. The
step-time passes leave such text raw without a report of their own, so the
warning for a deferred occurrence says it applies unless the expression
evaluates when the step runs. It is logged once for the step as authored, not
once per `forEach` iteration.
Both reports read authored step arguments only. Foreign text that reaches a
step argument as data, through a workflow input or a step output, is passed
through as literal text with no report.

`swamp workflow validate` fails `Task expressions in job '<job>' step
'<step>'` for text a run fails on: where a task names what it runs, in a
whole-field record expression, and in step arguments that read an unlisted
root. The message for an unlisted root names it and points at `literal()`,
or, for a `globalArgs` path, at a step input. The check is static, so it
fails every unlisted root in step arguments, including one in a branch a run
would never evaluate (`${{ true ? "x" : nonexistent.x }}`); there it
is stricter than a run.

A root that nearly spells a swamp namespace gets a hint
(`misspeltSwampNamespace`, `src/domain/expressions/swamp_namespaces.ts`):
`input` for `inputs`, `modle` for `model`. A root counts when it is a namespace
with one slip: a letter dropped or added, two adjacent letters swapped, or, in a
namespace of five letters or more, one letter replaced. Replacing a letter in a
short namespace reaches unrelated words (`date` for `data`), so that does not
count. Such a root is unlisted, so the run and validate fail it either way;
the validate message adds `Did you mean '<namespace>'?`. The known foreign
roots are near no namespace and are never named.

The schema check skips only the unresolved fields. The resolved ones are
still coerced, checked against the schema, checked for unknown keys and given
their zod defaults, exactly as when every global argument resolved; an
unresolved field is never replaced by its default, so the Proxy still guards
it. The check is lenient, so missing fields are not required
(`parseGlobalArgumentsLeniently` in `src/domain/models/zod_type_coercion.ts`,
shared with `swamp behavior validate` and direct type execution; `behavior
validate` still skips the value check when any field holds an expression, and
direct type execution checks only the static fields). `behavior validate` alone
also reports required fields absent from a definition in `models/`
(`missingRequiredGlobalArgumentIssues`), whether or not other fields hold
expressions; see `design/primitives/behaviors.md`. It uses the
schema's `.partial()`. An object schema with refinements refuses `.partial()`
in zod 4, so its fields are checked one by one. When they all pass and no field
is unresolved or stripped, the whole schema then runs over the input, so
object-level refinements such as "apiKey or token is required" are enforced.
Zod skips refinements while a required field is missing, so an object that
leaves out a required field without a default is not refined; the
missing-field issues themselves are dropped, as the check is lenient. An async
refinement cannot run in this synchronous check. A schema without
`.partial()`, such as a transform, is parsed whole, and passes unchecked when
some field is unresolved, since it cannot check an incomplete object.

## Other Services' Template Syntax

Many services have template languages of their own. Datadog, Grafana,
Prometheus, Handlebars, Go templates, Argo Workflows, Jinja and Terraform use
`{{ ... }}` or `${ ... }`. A behavior that talks to one of them holds that text
in its arguments, and swamp passes it to the method unchanged. Only `${{ ... }}`
is swamp's syntax.

Validation looks for text that resembles a swamp expression with its syntax
slightly wrong: `{{ ... }}` with no leading `$`, and `${ ... }` with a single
brace (`scanTemplateSyntax`, `src/domain/models/template_syntax_scan.ts`). This
runs in `swamp behavior validate` and in the validation a workflow step runs
before its method. It reads authored text, never evaluated values. A workflow
step that runs a behavior type directly (`modelType`, `modelName` and inline
`globalArgs`) validates a definition built from its arguments after the workflow
evaluator substituted them, so there the scan reads the step's arguments as
written in the workflow instead, key by key (`templateScanGlobalArguments`,
`src/domain/workflows/execution_service.ts`). Text that evaluation produced,
from a `literal()` call, a workflow input or a step output, is never flagged.
Each match is classified with the rule the runtime applies to
`${{ ... }}` text (`isSwampExpression`). **A match is a mistake exactly when,
with the syntax corrected, swamp would claim it as its own expression.**

- `{{ self.name }}`, `{{ model.vpc.resource.vpc.main.attributes.VpcId }}`,
  `${model.x.y}`, and `{{ inputs.env }}` in a definition that declares `env`
  are swamp's. They fail the `Expression paths` check, and in a workflow they
  fail a step whose method is delivered them: one in the global arguments or
  in the step's own method.
- `{{host.name}}`, `{{#is_alert}}`, `{{ .Values.x }}`, `${HOME}`,
  `${var.region}`, and `{{ inputs.parameters.x }}` (an undeclared input) are
  not. They produce the `Template syntax passed through` warning, which never
  fails validation or a step.
- `{{ ... }}` or `${ ... }` text whose inside CEL cannot parse is not swamp's.
  A `${{` that is unclosed (below) is still reported.

**Where an expression ends.** Every reader of `${{ ... }}` text finds
expressions with one scanner (`scanExpressions`,
`src/domain/expressions/expression_scanner.ts`). The raw text of an expression
keys the maps that carry its value, so evaluation, validation, dependency,
vault and sensitive-field checks must all cut a value at the same places.

1. The legacy boundary is the first `}}` after at least one character of
   expression text. When that text parses as CEL it is final, so every
   expression that worked before keeps its exact text: `${{ '{{' }}` still
   evaluates to `{{`.
2. Otherwise a quote-aware walk from the opening finds the first `}}` outside a
   CEL string literal. A `}}` inside a `//` comment still ends the expression;
   the comment only keeps a quote in it from opening a string. The walk's
   boundary is used when its text parses, so `${{ '{{host.name}}' }}` and
   `${{ literal('{{host.name}}') }}` are one expression each. The legacy rule
   cut both short at the first `}}`.
3. Otherwise the legacy boundary stands, so malformed text is guarded and
   reported as it always was.

A rejected walk records the lexer states it passed through. A later walk that
reaches one of them is rejected at once and keeps its legacy boundary: a memo
hit is final. Each (position, lexer state) pair is walked at most once by a
rejected walk, and accepted walks cover disjoint text, so a scan, parsing
included, is linear in the length of the value. Without the memo, a value with
many `${{` and a quote that never closes would re-walk the same tail from each
opening.

Parsing uses the grammar evaluation uses, including optional syntax such as
`.?name.orValue('')` (`parsesAsCel`, `src/domain/expressions/cel_grammar.ts`).

The quote-aware walk has one accepted consequence. A quoted string that holds a
`}}` and then a later expression is now one string literal:
`${{ 'a }} b ${{ inputs.x }} c' }}` evaluates to `a }} b ${{ inputs.x }} c`,
and `inputs.x` is not substituted (in a global argument, the guard then
reports the produced `${{ inputs.x }}`; see the limitation below). The legacy
rule read it as a broken expression followed by `${{ inputs.x }}`. A string
the author closed is kept whole rather than split, and the legacy boundary
still wins whenever its text parses, so no expression that evaluated before
changes.

When an expression does not parse, validation looks for a sign that it ran
past its intended end: a `{{` after its opening, or a lone `}` after valid CEL,
typed for `}}`. With such a sign, it tries ending the expression at each later
`}}` before the next expression, up to 16 of them:

- If one of those ends parses, the expression was cut short, typically by a
  string left open. The braces that start in it fail with their own message:
  close the string, and pass the braces through with `literal()`.
- If none parses, the expression is unclosed, as in
  `${{ self.name } && docker ps --format '{{.Names}}'`, which runs on to the Go
  template's `}}`. So is one that swallows a later expression
  (`${{ self.name } && echo ${{ self.version }}`), one that runs on to a JSON
  `}}`, and a `${{` with no `}}` after it at all. The error names the missing
  brace, and the expression's references are not checked, so the mistake gives
  one error. The last shape also catches a JavaScript template literal that
  interpolates an object (`${{a: 1}.a}`), which is rare in a definition;
  another service's `${{` is written as `${{ literal('${{') }}`.

Both failures hold even in a declared field (below), because they are broken
swamp expressions, not another service's text. Text with no sign, such as prose
`${{ ... }}` or an Azure Pipelines `${{ if ... }}`, still passes through
unreported. So does a CEL map literal cut short by its own `}}`, as in
`${{ {'a': {'b': 1}} }}`: the scanner understands quoted strings but not
braces. A `${ ... }` inside an expression is ordinary CEL string content and is
not reported, and neither is `{{ ... }}` inside a quoted CEL string.

**Passing text through with `literal()`.** `literal(string): string` returns
its argument unchanged. It lets one value mix a swamp expression with another
service's template text:

```yaml
globalArguments:
  # inputs.env = "prod" → "prod alert, crashed on {{host.name}}"
  message: ${{ inputs.env }} alert, crashed on ${{ literal('{{host.name}}') }}
```

It passes shell text the same way (`${{ literal('${HOME}') }}`), and a literal
`${{` (`${{ literal('${{') }}`). A plain quoted string evaluates the same, but
`literal()` states the intent, and its argument is exempt from reference
detection. The string argument of a bare `literal('...')` call is never read as
a reference: it raises no env-var warning, adds no behavior dependency or vault
allowlist entry, and causes no deferred-binding read (`maskLiteralCalls`,
`src/domain/expressions/cel_string_lexer.ts`). A non-string argument, as in
`literal(inputs.x)`, is still a real reference. Validation accepts an
expression that reads no root identifier, a constant such as
`literal('{{a}}') + ' on-call'`.

`literal()` can carry swamp-shaped vendor text, such as GitHub Actions
`${{ inputs.version }}`, through a workflow step's `inputs` to a method
argument. The later step-time passes refuse that text without a warning, as
constant output (see the inert-data rule below). A nested child workflow
inherits the parent's constants whose output its inputs hold, so the child's
steps stay quiet too. A constant reads no binding, so inheriting one grants
the child nothing.

`literal()` is registered only in the internal evaluator, not in the extension
baseline. Remote workers need no upgrade for it: they receive arguments the
orchestrator has already evaluated, so the worker protocol version did not
change. The datastore config resolver still accepts only `env.VAR` and
`vault.get(...)`, and rejects `literal()` with its usual
`Unsupported expression` error.

**Limitation.** `literal()` cannot pass through `${{ ... }}` text that names a
swamp namespace, such as GitHub Actions `${{ inputs.version }}` or
`${{ steps.x.outputs.y }}`. `${{ literal('${{ inputs.version }}') }}` evaluates
to `${{ inputs.version }}`, but the global-argument guard
(`containsSwampExpression`, above) runs after evaluation and reads the produced
text as an unresolved swamp expression. It cannot tell produced text from
authored text, so the method sees an
`Unresolved expression in globalArguments.<field>` error. Neither a
`foreignTemplate` declaration nor a workflow input changes that: the guard reads
neither. Method arguments are not re-checked after evaluation, so such text
belongs in a method argument, as `command/shell` takes its `run` script, where
`literal()` passes it through unchanged.

A workflow step that runs a model type directly has the same limitation, at an
earlier point. Its `globalArgs` are saved in an auto-definition, and a saved
definition is read back as authored source, so the step saves `literal()`
output only as another system's text, wrapped in a `literal()` call of its
own, and refuses swamp's (see
[Position and Value Provenance](#position-and-value-provenance)).
`${{ literal('${{ github.sha }}') }}` reaches the method as `${{ github.sha }}`
on that run and every later one.
`${{ literal('${{ inputs.version }}') }}` fails the step with
`Refusing to persist definition` (swamp-club#3401). `swamp workflow validate`
fails the same text ahead of a run when `literal()` or a constant expression
(one with no free roots) builds it, splicing those constants as a run does. Text
whose shape depends on an expression that reads a binding, such as
`${{ inputs.v + literal('${{') + ' inputs.version }}' }}`, is refused only by
the run.

Validation treats every swamp root as bound. The runtime binds `run`, `steps`,
`workflow` and `webhook` only inside a workflow. One definition can run both
directly and as a workflow step, so validation takes the stricter view on
purpose.

**Colliding names.** Some vendor vocabularies reuse swamp's root names. Text in
them classifies as swamp's and fails:

- Datadog tag variables such as `{{env.name}}`
- Argo Workflows' `{{workflow.name}}` and `{{steps.gen.outputs.result}}`
- Jinja templates that read `env` or `data`
- Terraform interpolation such as `${data.aws_ami.ubuntu.id}` or
  `${self.private_ip}`
- Text with no free root at all, which `isSwampExpression` counts as swamp's:
  literals such as `{{ true }}`, and calls such as Jinja's `{{ now() }}` or
  Ansible's `{{ lookup('env', 'HOME') }}`

The error names the ways out. The value can pass the text through with
`literal()`, which passes validation and evaluates to the literal text: `${{
literal('{{env.name}}') }}` for `{{ ... }}`, or `${{
literal('${data.aws_ami.ubuntu.id}') }}` for `${ ... }`. Or the behavior type
can declare the field as foreign template text (below). CEL string
concatenation, as in `${{ "{" + "{env.name}" + "}" }}`, still works, but
`literal()` is the recommended form: it reads as the text it produces, and its
argument is exempt from reference detection. Both work the same in a workflow
step that runs a behavior type directly, since the scan reads the step's
authored arguments there (above).

The definition such a step saves in `.swamp/auto-definitions/` holds the
evaluated values, not the `literal()` call. Storing the authored text instead
would store expressions that only resolve inside the run that passed them in.
A later workflow step that reuses the auto-definition, by `modelName` without
supplying the argument or by `modelIdOrName`, does not scan its stored values:
they are another run's evaluated arguments, not authored text
(`StepExecutorDeps.isAutoDefinition`, answered by
`YamlDefinitionRepository.isAutoDefinition`, which compares definition IDs).
Arguments that step supplies are still scanned as written, and a definition in
`models/` is scanned as stored. Running `swamp behavior validate` on the
auto-definition by name can still report the braces. When it reports anything,
it adds an `Auto-definition` warning saying that swamp wrote the definition from
a run's evaluated arguments, that its findings may be text evaluation produced
rather than mistakes, and that any change belongs in the workflow step or
command that wrote it. Validating all behaviors skips auto-definitions.

**Declaring a field.** A behavior type marks a global or method argument that
holds another service's template syntax with `.meta({ foreignTemplate: true })`
on its Zod schema (`extractForeignTemplateFields`,
`src/domain/models/foreign_template_fields.ts`). Validation skips the field and
everything below it, so it reports neither error nor warning there. The
declaration silences only this check. It never disables `${{ ... }}`
evaluation: expressions in the field are still validated and evaluated. It has
no effect on sensitive handling or vault resolution. `command/shell` declares
its `run` argument, because shell parameter expansion such as `${HOME}` is
ordinary there.

The metadata is found the way `sensitive` is. It is read from the field itself
and through `optional`, `nullable` and `default` wrappers, but not through
`.transform()`.

**Foreign `${{ ... }}` text.** `${{ ... }}` written for another templating
system, such as GitHub Actions `${{ github.sha }}`, is judged the way the
runtime guard on global arguments judges it (`isForeignExpression`, above), so
validation never passes text that the run then refuses. It is classified before
the model, self and env reference checks, whose extractors would otherwise
read `github.event.model.foo` as a model reference. Foreign text joins the
`Template syntax passed through` warning, and a declared field silences it there
too. The `Global arguments` schema check keeps foreign text in, as the run does,
rather than skipping the check. Two cases still fail: text whose first name is
one of the repo's behaviors (`${{ my-vpc.VpcId }}` is a missing `model.`
prefix), and text that CEL cannot parse.

## Sensitive Data

Vault secrets are read with `vault.get('<vault-name>', '<key>')`, the only
vault expression form supported. Vault expressions are never evaluated at
definition-evaluation time. They resolve at runtime and are never persisted.

Whether an expression is a vault expression is decided from its parse
(`containsVaultExpression`,
`src/domain/expressions/expression_evaluation_service.ts`): any read of the
`vault` namespace counts, so no spelling of a vault read can slip into the
persist phase. Only a direct `vault.get(vaultName, secretKey)` call is
resolved. After those calls are resolved, an expression that still reads
`vault`, such as `cel.bind(v, vault, v.get('aws', 'key'))`, fails with an
explicit `Unsupported vault expression` error rather than evaluating with the
vault object unbound (`assertNoUnresolvedVault`,
`src/domain/expressions/model_resolver.ts`). `vault.get(...)` text inside a CEL
string literal or comment, such as `literal('vault.get(a, b)')`, is text and is
never resolved, and `self.vault.get(...)` is a member, not the namespace.

**Constant expressions in sensitive fields.** A sensitive global
argument must be a runtime reference, not a value stored in the definition
(`extractSensitiveFields`, `src/domain/models/sensitive_field_extractor.ts`). A
value made only of expressions that read nothing, such as
`${{ literal('hunter2') }}` or `${{ 'hunter2' }}`, evaluates to the text it
holds, so the definition YAML stores the secret in cleartext. It is rejected as
a literal secret everywhere one is: on save, `swamp behavior create`, a method
run and direct execution, and `swamp doctor secrets` reports stored ones. The
empty string and null carry no text and stay allowed, and so does an expression
that does not parse, which never evaluates to a value.

### Example

Set `keyData` from the `machineKeyData` key of the configured `aws` vault:

```yaml
id: 0bc79a8f-d9d2-4ec5-a37f-8d88bbb3ee27
name: baz
version: 1
tags: {}
globalArguments:
  keyData: ${{ vault.get('aws', 'machineKeyData') }}
```

### Only Author-Written Expressions Are Evaluated After Substitution

CEL evaluation splices values into the definition tree as raw text, and later
passes walk that same tree:

- the runtime pass that resolves `vault.get()` and `env` references;
- the step executor's second CEL pass over step inputs (and over a
  direct-execution definition synthesised from them), which resolves deferred
  `data.*`, `steps.*` and `self.*` references.

Without provenance, text that entered the tree only as data content would be
evaluated as if the author wrote it. A `vault.get()` or `env` reference would
resolve a secret directly. Other CEL, such as a `data.latest()` call on another
behavior's sensitive field, would read one through the evaluation context.

**A pass that runs after substitution evaluates an expression only if its raw
text was written in the workflow or behavior definition source.**
Expression syntax that arrives as data content is inert. It stays literal text
and a warning naming the path is logged (`partitionAuthored`,
`partitionAuthoredAt`).

The warning is left out where there is nothing to report (swamp-club#3402):

- **Constant output.** Text that an authored constant produces, such as the
  `${{ inputs.version }}` that `${{ literal('${{ inputs.version }}') }}`
  evaluates to, is the author's own words. A constant is an expression with no
  free roots, so it reads no binding. The texts each authored constant
  evaluates to are derived from the authored set, which data cannot extend, and
  are still refused, only silently. Data whose raw text happens to equal one of
  them is refused silently too. Output whose raw text changes on splicing
  still warns: a constant map rendered as JSON, text a sensitive-value
  sanitizer rewrote, and an expression assembled from the `${{ literal('${{') }}`
  fragment idiom.
- **Foreign text.** Text that no swamp evaluation could own
  (`isForeignExpression`), such as `${{ github.sha }}`, reads no swamp root and
  no vault, so refusing it hides nothing. Foreign text that arrived as data is
  refused with no report at all; the `Template syntax passed through` report
  below covers only authored step arguments.

A step reports each refused raw text once. The step-time passes over its
arguments (task, placement and selector resolution, the step-input and
definition passes, the runtime pass) share a rejection report
(`expression_rejection_report.ts`) that the step executor enters for each step
and `forEach` iteration, so injected text is still named once for every step it
reaches. Passes outside a step (run-start evaluation, `forEach` expansion,
guards, assertion messages) warn once per occurrence.

The silence is decided from raw text, never from provenance. An occurrence in
an authored range is not enough: several passes are handed
`ProvenanceMap.authored()` when they do not know where data sits, so a
position rule would silence text injected through them.

`collectAuthoredExpressions()` collects the authored set from each source
before any CEL evaluation runs. The sets from every author-written source
feeding a run are unioned:

| Source                     | Collected from                                                              |
| -------------------------- | --------------------------------------------------------------------------- |
| Behavior definition        | the definition on disk, in both the normal and `--last-evaluated` paths     |
| Workflow                   | the workflow YAML on disk, before evaluation, at fresh-run and resume seams |
| Method-run `--input` flags | operator-typed values, on `swamp behavior run` only                         |
| Parent workflow            | the parent's expressions the child's inputs still hold, and its constants   |
| Evaluated caches           | the set persisted with each evaluated definition and evaluated workflow     |

Evaluated caches carry their own set because `--last-evaluated` runs the
cached tree without the evaluator. If the source changed since, the current
source alone cannot vouch for an expression still in the cache. On load, the
persisted set is unioned with the current source's set, never substituted for
it.

Workflow runs do not seed CLI `--input` values. Trigger inputs and CLI
inputs merge into one map before the evaluator sees them, so a vault reference
passed to `swamp workflow run --input` is inert (fail-closed). Two more sources
are deliberately not trusted:

- Step `task.inputs` are not seeded at step-execution time, because the
  workflow evaluator has already substituted data into them. The
  workflow-source set covers author-written step inputs instead.
- A direct-execution definition is not seeded. It is synthesised from
  `task.inputs`, not loaded from the repository, so it is not an authored
  source.

The set guards available-expression resolution, forEach expansion,
whole-record inputs/global arguments, step-input and definition evaluation,
runtime selectors, inherited placement, guards, and assertion-message
interpolation. Whole-record fields reject untrusted expression strings without
evaluating them. Bare assertion predicates are checked separately against the
original authored CEL source, so substitution cannot turn a supplied string
into an executable predicate. These checks cover fresh runs, resumed runs,
nested calls, and evaluated-cache replay.

Placement merges workflow → job → step defaults, then resolves target, labels,
and platform through the same provenance-gated runtime resolver.

Parent-authored runtime expressions passed to child inputs keep the parent's
scope. For example, `${{ env['HOME'] + inputs.suffix }}` uses the parent's
`suffix`, even if the child has no `suffix` or a different one. Internal
references point to records holding the original expression and the parent's
`inputs`, `self`, `run`, `workflowRunId`, and `steps` bindings. The same
expression authored by the child uses child scope. A reference passed through
another nested workflow keeps its existing scope.

Runs and evaluated caches persist these scoped records alongside provenance.
They do not capture the process environment, service objects, or resolved
vault secrets. Execution rebuilds service-backed namespaces and resolves vault
values through the secret bag. Scope metadata is optional: older artifacts keep
their existing provenance handling, and missing parent bindings are never
rebuilt from child inputs.

The parameter carrying the set is required and typed `ReadonlySet<string> |
"unrestricted"`, so the compiler forces every caller of these passes to state
whether its input is author-written. `"unrestricted"` is only for callers that
applied no substitution, such as behavior validation on definitions read
straight from the repository.

The env classifier also treats any bare `env` identifier (dotted,
bracket-index or passed as a value) as a runtime reference. No form of env
access is evaluated in the persist phase or written to an evaluated definition
on disk.

This is separate from the sensitive-field gating on the data read path. That
gate limits which stored fields get vault references resolved when read, and
passes a non-sensitive field's literal text through untouched. This rule
decides whether such text is ever evaluated.

### Position and Value Provenance

The raw-text rule above vouches for expression *text*, not for a position. Data
that holds the exact raw text of an expression the author wrote elsewhere would
pass it. A workflow input `x ${{ inputs.text }} y` expands into itself on every
later pass. Data that quotes an authored `vault.get(...)`, `env` or deferred
reference resolves that secret at whatever argument the data reaches.
Provenance therefore also records *where* data sits.

**Data ranges.** Every substitution returns a `ProvenanceMap` alongside the
tree. For each path, the map records either that the whole subtree is data,
which `[start, end)` ranges of the string came from data, or that the own keys
of the object at that path are data while the values under them are described on
their own. A pass that runs after substitution evaluates an expression
occurrence only if the raw-text rule allows it **and** the occurrence does not
overlap a data range. Partial overlap counts as data, so text spliced next to
authored text can never complete an expression across the boundary. An opening
delimiter that straddles a splice boundary is data too, whatever either side's
standing: one completed by the text beside a splice, such as
`${{ literal('$') }}{{ inputs.version }}`, or by two adjacent splices, was
written by neither side (`replaceExpressionsTracked`). Paths spell
an object key that is not a plain segment (one containing `.`, `[`, `]` or `"`,
or empty) as `["…"]`, JSON-quoted, exactly as expression extraction reports it,
so a caller-chosen key can never collide with a nested path or an array index.

The gate is strictly narrower than the raw-text rule: it never evaluates an
occurrence that rule refuses. The only thing it changes is refusing
expression text that sits inside data. Substitution stays keyed on raw text, so
authored copies of an evaluated expression at other paths still receive the
run-start value, as they always have. The one exception is an occurrence inside
a data range, which is skipped.

**Data arguments.** A method argument marked `.meta({ data: true })`, and an
input named by `--input-data`, is a data range wherever a caller supplied it:
in the inputs map, at the method argument it lands in, and, for a definition
input the marked argument's own source reads through `inputs.*`, in every
splice of that input. Expression text there is never added to the run's
authored set. The marker reaches only what the argument's source names
directly; a value routed through a global argument and `self.globalArguments`
is not followed.

**Value provenance.** CEL context bindings carry the same maps, so an authored
expression that travels as a value keeps its standing. Examples are a
`vault.get(...)` passed through method-run `--input`, a step input, a runtime
global copied through `self.globalArguments`, and a parent's deferred reference.
A method-run `--input` value is otherwise data: the map for each caller-supplied
key marks the whole value data except the expression occurrences the operator
typed, so a plain value spliced into a sensitive argument is masked in the
evaluated cache and the reports (swamp-club#3681) while the typed expression
still resolves. An object the operator types keeps its keys and its other
values as data beside such an occurrence, so a sensitive record it supplies is
masked at the record whether or not a vault reference or a constant was typed
into it. Under `--literal-inputs` the whole value is data. A schema default is
the definition's own and stays authored.
Data provenance travels with values the same way. The splicing expression
decides the provenance of what it splices:

- A direct read of a binding copies that binding's map to the destination
  offset. A whole-field splice copies it to the destination path. A lone
  opening delimiter in the value, one that begins no whole occurrence, is data
  whatever the binding's standing, so an input defaulting to `${{` cannot join
  the authored text after it into an expression.
- A computed result that reads only authored bindings is authored except its
  opening delimiters: each `${{` is data unless it begins an occurrence whose
  raw text appears in the authored parts of the bindings that expression read.
  Only the delimiter is marked, so the rest of a constant keeps its standing,
  and a result holding no delimiter is authored whole (`delimiterDataMap`).
- Any other result, such as computed CEL that reads data, a `literal()` call
  whose argument holds a whole expression, or an object embedded as JSON,
  follows the read-set rule. The `literal()` case keeps such text data whole,
  so the shell model passes `${{ literal('${{ github.sha }}; echo x') }}` as
  one quoted value rather than pasting the text after the delimiter into the
  command line. An expression occurrence inside it is
  authored only if its raw text appears in the authored parts of the bindings
  that expression read. Everything else in the result is data: the text around
  such an occurrence, every other value, and the own keys of every object
  holding one; a subtree holding none is data whole. The read set comes from
  the CEL AST and widens to the whole binding root on dynamic access.

In both computed cases the expression's own text never vouches, and neither
does an occurrence `literal()` output contains, so
`${{ '${{ inputs.version }}' }}`, `${{ literal('${{') }} inputs.version }}` and
`${{ '$' + '{{ inputs.version }}' }}` all splice expression text that is data
(swamp-club#3477). Vouching is by raw text over whole binding roots: a constant
or `literal()` fragment that rebuilds the exact text of an occurrence held in
an authored part of a root the same expression reads is vouched by that root.
It admits only text the author wrote there. An evaluated cache replays the maps
it stored, so `--last-evaluated` on a cache written by an earlier version keeps
that version's maps until the next evaluation rewrites it.

The model namespace map is built in bulk from its data paths. Each computed
splice builds a root's map once and reuses it for that splice's authored-text
scan. The scan skips whole-data subtrees before reading their values, so
provenance inspection never triggers lazy behavior resource or file loaders.
Partly data-origin strings and objects still get scanned at their authored
positions. Maps are not cached between splices because execution can add data to
the context. These choices preserve the same provenance decisions while avoiding
repeated map copies and unrelated data reads.

The run-start `swamp.workflow.evaluate` span records the work of a successful
evaluation. Counts and timings contain no expression text or values:

| Attribute                         | Meaning                                                                   |
| --------------------------------- | ------------------------------------------------------------------------- |
| `workflow.expression_occurrences` | Authored occurrences after the position gate, before runtime deferral     |
| `workflow.expressions_distinct`   | Distinct raw expressions among those occurrences, including deferred ones |
| `workflow.cel_evaluations`        | Actual CEL attempts, including handled foreign-text failures              |
| `workflow.model_keys`             | Model namespace keys, including name and UUID aliases                     |
| `workflow.cel_duration_ms`        | Cumulative elapsed time awaiting CEL, including handled failures          |
| `workflow.provenance_duration_ms` | Cumulative time computing splice origins; excludes later substitution     |

The existing `workflow.expressions_evaluated` attribute keeps its meaning:
distinct successfully evaluated raw expressions. Repeated occurrences still
evaluate separately. Subphase timings need not sum to the span duration, which
includes extraction and substitution. A fatal error retains the error span
without success diagnostics.

Authored namespaces are an allow-list:

- `inputs`, per key, as described below.
- `self.globalArguments`. For direct execution this takes the routed
  provenance.
- `model.NAME.definition`.
- Deferred-reference bindings.

Every other namespace is data: `data.*`, behavior resources and files, step
outputs, forEach items, `run.tags`, `workers`, execution errors, and file
contents. So is expression text a constant produces, through `literal()` or a
plain CEL string: `spliceOrigin` marks its delimiters data where they land, even
when the workflow also writes the same expression as one, so the raw-text rule
never vouches for it. Every stored
definition, from any swamp version, is authored. That is
sound because direct execution never persists a global argument's expression
occurrence that lies in a data range as it is, whatever the authored set says:
it stores the occurrence inside a `literal()` call or refuses it. Vault
references that swamp writes for sensitive values (`writtenReferences`) are
authored at their new positions.

**Data text stored as text.** Expression text from data that is about to be
saved in a definition is stored as a `literal()` call of its own, the
occurrence's text quoted in a single-quoted CEL string
(`literalOccurrence`, `src/domain/expressions/cel_grammar.ts`):

```yaml
label: "pre ${{ literal('${{ github.sha }}') }} post"
```

Every later load evaluates that constant call, in time linear in its length,
to the original text, and `spliceOrigin` marks `literal()` output data where
it lands, so nothing inside it is evaluated again. Which roots or functions
swamp binds, now or later, makes no difference. This is how `literal()` output
such as GitHub Actions `${{ github.sha }}` reaches a direct step's global
argument. Two places save global arguments: a direct step persisting its
auto-definition (`resolveOrCreateDefinition`, which compares a stored
definition against the wrapped form so an unchanged value is not saved again),
and a `runModel` call by type and name that creates the definition, where
every occurrence is the caller's. An occurrence the author wrote, a vault
reference swamp wrote, and a fragment that is not a whole occurrence
(`${{ env.X` alone) are stored as they are.

An occurrence nothing vouches for is wrapped only when it is another
templating system's text (`storedTextRefusal`,
`src/domain/expressions/swamp_namespaces.ts`), judged as the run that reads
the argument judges it. When the method reads a global argument, any
`${{ ... }}` text left in it must be another system's, or the read fails with
`Unresolved expression` (`containsSwampExpression`); behavior validation of
the evaluated definition applies the same test. So the occurrence must parse,
read no swamp binding (`readsSwampBinding`, with a hyphenated name on a known
foreign root read as one name, so `needs.build-env.outputs.url` reads no
`env`), and be claimed by no swamp scope as written (`isForeignExpression` on
the raw text). A hyphenated name is accepted only when the run also reads it
as another system's text: CEL reads `${{ needs.build-vault.outputs.url }}` as
`needs.build - vault.outputs.url`, which reads `vault`, and
`${{ matrix.node-18x }}` does not parse at all, so both are refused with a
reason that names the subtraction. `needs.build-env.outputs.url` and
`matrix.os-2022` are accepted. Anything else is refused: swamp's own text
such as `${{ inputs.version }}` (swamp-club#3401), which, wrapped, would reach
the method as text the read guard rejects; text that does not parse; text
with no root at all; and text nested too deeply to analyse. Both save
paths also refuse any expression text in a sensitive global argument, since
any constant inside it would be written in cleartext; the refusal withholds
the value.

Before the wrapping, text such as `${{ true || github.sha }}` that `runModel`
saved was read back bare, and the next load evaluated it to `true`. It now
reaches every run as the text it is.

A definition's foreign text vouches for nothing. A stored definition's
expressions count as authored for the step that runs it, and the raw-text rule
would otherwise match a hand-written `${{ parameters.x }}` against the same
`literal()` output in that step's own inputs and evaluate it there as the
author's expression. The step's inputs are therefore vouched for by the
workflow source and by the definition's expressions that are not another
system's text. Text a run stored is a `literal()` call, which matches no
step input's produced text.

A refusal names each occurrence with the reason it was refused, and repeats at
most 120 characters of it. `swamp workflow validate` fails `literal()` output
in a direct step's `globalArgs` that a run refuses, wherever the call sits in
the expression. It does not know the type's sensitive fields, so it does not
report text in one.

**Ingress.** Inputs get provenance per key, after coercion:

| Input                                                       | Provenance |
| ----------------------------------------------------------- | ---------- |
| `swamp workflow run/resume` caller inputs, webhook payloads | data       |
| Workflow input defaults, static trigger input literals      | authored   |
| Definition input-schema defaults                            | authored   |
| `swamp behavior run` inputs                                 | authored   |
| `swamp behavior run --literal-inputs` inputs                | data       |
| `swamp behavior run --input-data` inputs                    | data       |
| `swamp behavior run` inputs for a `data: true` argument     | data       |
| Child workflow inputs                                       | parent's   |

**Where it is enforced.** Every evaluated-cache save states its map: the
parameter is required, and `integration/expression_provenance_rules_test.ts`
fails on a production save passing `undefined` or an empty map, and on any
caller of the raw-text gate other than `partitionAuthoredAt`. In memory, a
binding with no map is authored, which is how it worked before this rule. Data
is marked where it enters `inputs`, `self` or `run`: workflow caller inputs,
spliced step inputs, routed direct-execution globals, forEach items, child
inputs, and `--literal-inputs`. A caller input that is an object is data whole,
keys included, unless a default or a schema property describes it, in which case
each property is judged on its own; a record of secrets keyed by name is then
masked at the record, and its keys never enter a map's paths (swamp-club#3681).
A transform that rewrites a value holding data (input coercion, JSON parsing)
makes that value data in its entirety. Raw and sanitized copies keep separate
maps; where two copies of one string differ, only the differing span is data.

Evaluated caches and run records store the map, as ranges only and never text.
The field doubles as the format marker. An artifact with the field present but
unreadable is refused. An artifact without the field was written before this
rule existed and replays with the raw-text rule alone, as it did then. Auto
definitions persisted from data before this rule are already authored and stay
that way.

The read-set rule leaves one residual. In a computed result, data text
identical to an authored reference that the same expression also read resolves
that reference into the same argument. It cannot reach any reference the
expression did not already read.

A second residual comes from treating stored definitions as authored. Direct
execution never stores a whole expression from data bare, but a fragment
(`${{ env.X` alone) is ordinary text and is stored, as it always was. Two such fragments read back from stored
definitions and placed side by side by an author-written expression could
complete one. Refusing fragments would refuse data that is accepted today, so
this is left as it was before the rule existed.

### Dynamic Vault Arguments

vault.get() arguments can be CEL expressions when passed as bare tokens
(without quotes). A bare-token argument containing a `.` (member access) is
CEL-evaluated against the expression context before the vault lookup:

```yaml
# Resolve vault name and key from workflow inputs:
globalArguments:
  apiKey: ${{ vault.get(inputs.vaultName, inputs.secretKey) }}
```

```yaml
# Mixed: literal vault name, dynamic key from inputs:
globalArguments:
  password: ${{ vault.get('prod-vault', inputs.passwordKey) }}
```

Quoted arguments are always used verbatim. So are bare tokens without a `.`
(e.g. `my-vault`), for backwards compatibility; they cannot be mistaken for CEL
expressions.

If a dynamic argument references a missing input or evaluates to a non-string,
the lookup fails at runtime with a clear error. It does not silently use the
expression text as a literal key.

**Security note:** In local execution, dynamic vault.get() arguments let
workflow inputs select any registered vault and key. The authored-expression
rule above does not limit this: the expression text is author-written, so it
stays resolvable, and only its arguments are evaluated at runtime. If
those inputs carry attacker-controlled data, the caller still picks the vault
and key. This is acceptable because the local user already has filesystem
access to vault configurations. In remote execution (serve dispatch), the
`hasDynamicRefs` flag on the `VaultExtractionResult` bypasses the per-dispatch
secret allowlist, while `DENIED_VAULT_NAMES` / `DENIED_SECRET_KEY_PREFIXES`
still block infrastructure secrets.

A reference is dynamic only when an argument is evaluated: an unquoted argument
holding a `.`. `vault.get(prod, API_KEY)` names its vault and key as plainly as
the quoted form, so it is a static reference. It enters the per-dispatch
allowlist and is checked against a workflow's `vaults:` list by `swamp workflow
validate`.

**Known limitation:** `vault.get(self.item.vaultName, self.item.key)` inside a
`forEach` step cannot resolve, because the forEach iteration context is not
available during runtime vault resolution. For per-target secrets in forEach
steps, use workflow inputs or an extension method.

### Shell Safety

When vault secrets appear in the `run` field of a `command/shell` behavior, the
shell behavior passes them as environment variables instead of embedding them
in the command string. This prevents all shell metacharacter injection: the
shell never parses secret content as syntax.

CEL evaluation replaces vault secrets with unique sentinel tokens. At the shell
behavior boundary, each sentinel becomes a double-quoted environment variable
reference (`"${__SWAMP_VAULT_N}"` on POSIX, `"$env:__SWAMP_VAULT_N"` on native
Windows PowerShell), and the raw values go through the process environment.
Shell variable expansion happens after command parsing, so metacharacters in a
secret stay literal data.

```yaml
# Secret value: pass;rm -rf /
# POSIX shell receives: echo "${__SWAMP_VAULT_0}"
# Windows PowerShell receives: Write-Output "$env:__SWAMP_VAULT_0"
# Both receive env __SWAMP_VAULT_0="pass;rm -rf /"
# Output: pass;rm -rf /  (literal, no injection)
globalArguments:
  run: "echo ${{ vault.get('my-vault', 'SECRET') }}"
```

As a result:
- `;`, `|`, `&`, `(`, `)`, `<`, `>` in a secret do not split or redirect commands.
- `$VAR_NAME` and `$(cmd)` in a secret are not expanded or executed.
- `` `cmd` `` in a secret is not executed.
- `!` in a secret does not trigger bash history expansion.
- All current and future shell metacharacters are handled; there is no
  character blocklist.
- Non-shell contexts (extension behaviors, API calls) get the exact raw secret
  values, with no escaping artifacts.

#### Data in `run`

The same guarantee covers every value that came from data, not only secrets
(swamp-club#3868). Data is anything swamp did not read from the definition or
workflow source: an input a workflow's caller or a webhook supplied (a pull
request title mapped through `trigger.inputs` is set by whoever opens the pull
request), an `--input` value, a `data.*` read, a step output, a behavior's
resources, and `env.*`. Swamp records where each such value landed in an
argument (its provenance), and the shell behavior places each data range of
`run` as a reference to a generated environment variable named
`__SWAMP_IN_<n>`, with the context-aware references a secret read through data
gets: `"${__SWAMP_IN_0}"` unquoted, `${__SWAMP_IN_0}` inside double quotes, a
break-out `'"${__SWAMP_IN_0}"'` inside single quotes, and `"$env:__SWAMP_IN_0"`
on PowerShell (`${env:__SWAMP_IN_0}` inside double quotes, so text written
right after it is not read as part of the name). The text reaches the shell as
one literal word.

```yaml
# Caller input: name = "x; touch /tmp/p"
# POSIX shell receives: echo hello "${__SWAMP_IN_0}"
# env __SWAMP_IN_0="x; touch /tmp/p"
# Output: hello x; touch /tmp/p  (the shell never parses the text)
methods:
  execute:
    arguments:
      run: "echo hello ${{ inputs.name }}"
```

Authored text is unchanged: the definition's own text, `self.*`, and an input
whose value equals its schema default or static trigger literal are spliced
inline as before. Arguments a calling behavior's own code routes in through
`runModel` (method and global arguments alike), and a method argument an
operator sets whole with `--input` (`--input 'run=echo hi'` in direct
execution), are that code's or that operator's own text for the argument and
read as authored too. What an expression in such text reads at run time
(`env.*`, a deferred `data.*` read) is still data, placed like any other. A
value given with `--literal-inputs` (or `literalInputs` over serve) is data,
whole, and an `--input` value for a definition input that is spliced into `run`
is data.

Placement is refused, with code `shell_data_placement_refused`, where no
reference can expand or the text cannot be placed safely:

- data in a here-document with a quoted delimiter (POSIX) or inside single
  quotes (PowerShell);
- data inside shell arithmetic, quoted or not: `$(( ... ))`, `(( ... ))`
  (`for((`, `while((` included), `$[ ... ]`, an array subscript (`a[...]=`,
  `${a[...]}`) or a substring offset (`${s:...}`). bash evaluates an expanded
  value there again as an expression, and an array subscript in it
  (`a[$(id)]`) runs a command substitution, so no reference keeps the value
  literal. Swamp reads these spans from the text alone, so it may refuse one
  that quoting makes harmless;
- a `run` that is a single data value, which as one literal word could only
  name a program (several values with only spaces between them are not
  refused: see command position below);
- a host whose shell swamp does not know, and a remote step dispatched to such
  a worker;
- an `env` argument that is not an object of variables;
- a `--last-evaluated` replay of a cache saved before provenance was recorded
  (`evaluated_cache_without_provenance`): run once without the flag.

A value that is meant to be split into words or run as code is passed through
the `env` argument and referenced in `run`, where the author decides:

```yaml
env:
  FLAGS: "${{ inputs.flags }}"
  SCRIPT: "${{ inputs.script }}"
# Unquoted: split into words (and globbed; set -f to stop that), never parsed
run: deploy $FLAGS
# Deliberate: the author opts in to running the text as code
# run: eval "$SCRIPT"
# PowerShell: $env:FLAGS -split ' ', or Invoke-Expression $env:SCRIPT
```

Placement keeps the shell from parsing data as syntax. It cannot stop a
command from treating its own argument as code or as the program to run, so the
author still decides where data may go:

- in command position (`${{ inputs.tool }} --version`) the value names the
  program that runs;
- bash evaluates the operands of `[[ ... -eq ... ]]` and the other arithmetic
  comparisons, `let`, and a value assigned to a variable declared integer
  (`declare -i`, `local -i`) as expressions, as it does in `$(( ))`;
- `eval`, `sh -c`, `Invoke-Expression` and similar commands run what they are
  given.

Pass such a value through `env` and check it is what the step expects (a
number, a name from a fixed list) before using it there.

The recorded `command` attribute of a run shows the references, not the data.
A remote step is placed for the shell of the worker that runs it, on every
dispatch attempt (see [Remote execution](./remote-execution.md)).

## Environment Variables

All process environment variables are available in CEL through the `env`
namespace as `env.VAR_NAME`.

### Basic Usage

```yaml
globalArguments:
  homeDir: ${{ env.HOME }}
  configValue: ${{ env.MY_CONFIG_VALUE }}
```

### Security Warning

> **Warning:** Values read via `env` are not redacted or filtered. An
> environment variable used as a behavior attribute is stored on disk in the
> datastore `data/` directory (default `.swamp/data/`) as behavior output data,
> and is visible in `swamp data query` output. This includes sensitive variables
> present at runtime (e.g. `AWS_SECRET_ACCESS_KEY`, `GITHUB_TOKEN`, database
> passwords).

### Use `vault.get()` for Sensitive Values

For API keys, tokens, passwords, and other secrets, always use `vault.get()`
instead of `env`. Vault values are fetched at runtime and are never persisted in
behavior output data.

**Wrong: the secret is stored on disk in the datastore `data/` directory:**

```yaml
globalArguments:
  apiKey: ${{ env.API_KEY }}
```

**Right: the secret is fetched at runtime and never persisted:**

```yaml
globalArguments:
  apiKey: ${{ vault.get('my-vault', 'API_KEY') }}
```

See [Sensitive Data](#sensitive-data) for more on vaults.

### Over `swamp serve`

Expressions sent to serve are evaluated in the server process, so `env` is the
server's environment and `data.*` can reach any behavior. Serve authorizes
expression text against the principal who supplies it: a writer may only add
references to data they may read, and `env` in run inputs needs `write` on the
behavior, so put `env` references in the definition rather than in `--input`.
`evaluate` and `validate` never resolve `env`. See
[Expression references](./access-control.md#expression-references).

## Extensibility

Extension methods extend CEL through `ctx.createCelEnvironment()`
(surface 2 above), registering their own functions, types, and operators on an
isolated environment. There is no repo-level way to register custom CEL
functions in the internal evaluator. Its one swamp-defined function is
`literal()` (see
[Other Services' Template Syntax](#other-services-template-syntax)), which the
extension baseline does not carry.

## Runtime Guidance

When loading the YAML, swamp first parses the CEL expressions, then embeds
their values into the data structure. Evaluated definitions are written to the
datastore at `definitions-evaluated/` (default `.swamp/definitions-evaluated/`),
mirroring the `models/` directory. On datastore format 3 the file is named by
the behavior's id, not its name (see
[Evaluated copies are kept by id](./datastores.md#evaluated-copies-are-kept-by-id)).
Evaluated workflows go to
`workflows-evaluated/` (default `.swamp/workflows-evaluated/`). See
`SWAMP_SUBDIRS` in `src/infrastructure/persistence/paths.ts`. Both live under
`.swamp/`, which `swamp repo init` adds to the managed `.gitignore` section
(`src/domain/repo/repo_service.ts`).

These evaluated directories are internal working directories in the datastore,
used by the expression evaluation system.
