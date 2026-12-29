# Expression Language Reference

Behavior inputs support CEL expressions using `${{ <expression> }}` syntax.

## Reference Types

| Reference                                                               | Description                                                |
| ----------------------------------------------------------------------- | ---------------------------------------------------------- |
| `inputs.<name>`                                                         | Runtime input value                                        |
| `model.<name>.input.globalArguments.<field>`                            | Another behavior's global argument                         |
| `model.<name>.resource.<specName>.<instanceName>.attributes.<field>`    | A behavior's resource data field (spec → instance → field) |
| `model.<name>.file.<specName>.<instanceName>.{path\|size\|contentType}` | A behavior's file metadata (spec → instance → field)       |
| `file.contents("<modelName>", "<specName>")`                            | Lazy-load file contents from disk                          |
| `self.name`                                                             | This behavior's name                                       |
| `self.version`                                                          | This behavior's version                                    |
| `self.globalArguments.<field>`                                          | This behavior's own global argument                        |

> **Instance name convention:** For single-instance resources (most behaviors),
> `instanceName` equals `specName`. For example, a behavior `my-shell` with
> resource spec `result` is accessed as
> `model.my-shell.resource.result.result.attributes.exitCode`. Factory behaviors
> use distinct instance names — see the
> [writeResource API](../../extension/references/model/api.md#writeresource-api)
> for details.

## CEL Operations

- **String concatenation:** `self.name + "-suffix"`
- **Arithmetic:** `self.globalArguments.count * 2`
- **Conditionals:** `self.globalArguments.enabled ? "yes" : "no"`
- **Pass text through:** `literal('...')` returns its string unchanged, so one
  value can mix a swamp expression with another service's template syntax:
  `${{ inputs.env }} alert, crashed on ${{ literal('{{host.name}}') }}` →
  `prod alert, crashed on {{host.name}}`. Also for shell text
  (`${{ literal('${HOME}') }}`) and a literal `${{` (`${{ literal('${{') }}`).
  Its string argument is never read as a reference, and a `${{` that it or any
  CEL string produces is never joined with the text beside it into an
  expression.

`literal()` cannot pass through `${{ ... }}` text that names a swamp namespace,
such as GitHub Actions `${{ inputs.version }}` or `${{ steps.x.outputs.y }}`: in
a global argument the method then fails with
`Unresolved expression in globalArguments.<field>`. Put such text in a method
argument instead, where `literal()` passes it through unchanged.

## Current Time

Use `now()` for dates instead of a custom date behavior or a shell `date` step:

```yaml
since: ${{ (now() - duration('72h')).format('%Y-%m-%d') }} # 3 days ago, UTC
stamp: ${{ now() }} # RFC 3339, e.g. 2026-12-08T16:26:26.102Z
local: ${{ now().format('%F %H:%M %z', 'America/New_York') }}
```

- Offsets use `duration()`, which has no day unit: three days is `'72h'`.
- `format(layout[, tz])` takes only `%Y %m %d %H %M %S %L %j %a %b %z %F %T %%`
  (strftime). Any other directive fails the run. The zone defaults to UTC and
  takes an IANA name or a fixed offset such as `'+05:30'`.
- `now()` is read when the step or method runs, and again on every
  `--last-evaluated` replay; `swamp workflow evaluate` shows it unresolved and
  leaves a `forEach` over it unexpanded. For one instant shared by every step of
  a workflow run, use `timestamp(run.startedAt)` instead.
- Not available in grant conditions, `swamp data query` predicates or workflow
  run filters, and refused in a sensitive field, as a constant would be.

> **Combining two behaviors' data?** An expression that calls `data.*` inside a
> `map`/`filter`/`exists` lambda, or looks records up with `filter(...)[0]`,
> belongs in a behavior method — see [joins.md](../../data/references/joins.md).

## Data Versioning Functions

Access specific versions of behavior data using the `data` namespace:

| Function                                     | Description                               |
| -------------------------------------------- | ----------------------------------------- |
| `data.version(modelName, dataName, version)` | Get specific version of data              |
| `data.latest(modelName, dataName)`           | Get latest version of data                |
| `data.listVersions(modelName, dataName)`     | Get array of available version numbers    |
| `data.findByTag(tagKey, tagValue)`           | Find all data matching a tag              |
| `data.findBySpec(modelName, specName)`       | Find all data from a specific output spec |

**DataRecord structure** returned by these functions:

```json
{
  "id": "uuid",
  "name": "data-name",
  "version": 3,
  "createdAt": "2025-01-15T10:30:00Z",
  "attributes": {/* data content */},
  "tags": { "type": "resource" }
}
```

**Example usage:**

```yaml
# Get specific version
oldValue: ${{ data.version("my-model", "state", 2).attributes.value }}

# Get latest
current: ${{ data.latest("my-model", "output").attributes.result }}

# List versions for conditional logic
hasHistory: ${{ size(data.listVersions("my-model", "state")) > 1 }}

# Find by tag
allResources: ${{ data.findByTag("type", "resource") }}

# Find all instances from a factory behavior's output spec
subnets: ${{ data.findBySpec("my-scanner", "subnet") }}

# Null-safe access — use .? when data might not exist yet
priorFindings: ${{ data.latest("factory", "code-review").?attributes.?findings }}

# With inline default via .orValue()
priorFindings: ${{ data.latest("factory", "code-review").?attributes.?findings.orValue([]) }}
```

## Example with Expressions

```yaml
id: 550e8400-e29b-41d4-a716-446655440001
name: my-subnet
version: 1
tags: {}
globalArguments:
  vpcId: ${{ model.my-vpc.resource.state.current.attributes.VpcId }}
  cidrBlock: "10.0.1.0/24"
  tags:
    Name: ${{ self.name + "-subnet" }}
methods:
  create:
    arguments: {}
```
