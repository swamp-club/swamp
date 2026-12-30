# Direct Type Execution in Workflows

The default way to call methods from workflows. Use `behaviorType` +
`behaviorName` to drive inputs dynamically without managing definition YAML
files.

## Syntax

```yaml
task:
  type: behavior
  behaviorType: "@test/greeter"
  behaviorName: my-greeter
  methodName: greet
  inputs:
    greeting: Hello
    name: ${{ inputs.who }}
```

## Rules

- `behavior` and `behaviorType` are **mutually exclusive** — the schema rejects
  YAML with both.
- `behaviorType` requires `behaviorName` to name the auto-created definition.
- Auto-created definitions are stored in `.swamp/auto-definitions/` and exist
  for data ownership boundaries. Plain `swamp behavior search` and `list` leave
  them out; add `--auto` to include them. Use `swamp behavior get <name>` to
  inspect one.
- Inputs are routed between global args and method args using the type's schemas
  (method args take precedence on ambiguous keys).
- A step that gives any global argument must give all it needs: ones it leaves
  out are dropped from the auto-created definition. A step that gives none keeps
  the stored ones. Over a definition in `models/`, given ones apply to that step
  only, its own fill in the rest, and nothing is saved.
- An optional `globalArgs` field passes global arguments explicitly, bypassing
  the implicit routing. When present, `inputs` are treated as method arguments
  only. `globalArgs` is only valid with direct type execution.

## Explicit Global Arguments

Use `globalArgs` when you want to separate global arguments from method inputs
explicitly — especially useful for `forEach` fan-out where each iteration needs
distinct configuration:

```yaml
- name: deploy-${{self.env.name}}
  forEach: { item: env, in: "${{ inputs.environments }}" }
  task:
    type: behavior
    behaviorType: "@myorg/deployer"
    behaviorName: "deployer-${{ self.env.name }}"
    methodName: deploy
    globalArgs:
      region: ${{ self.env.region }}
      account: ${{ self.env.account }}
    inputs:
      version: ${{ inputs.version }}
```

## Tag the Created Behavior

Use `definitionTags` to tag the behavior the step creates, e.g. so a lifecycle
attached with `select.tags` gates it from its first method:

```yaml
task:
  type: behavior
  behaviorType: "@acme/work-item"
  behaviorName: "item-${{ inputs.id }}"
  methodName: open
  definitionTags:
    factory: my-team
    env: ${{ inputs.env }}
```

- Set only when the step creates the behavior. An existing one keeps its tags
  and the step logs a warning; add them with `swamp behavior edit <name>`.
- Values are text and may hold expressions. An empty or secret value fails the
  step.
- `tags` is not a task field, and workflow tags or `run --tag` tag the run's
  data, not the behavior.

## forEach Support

`behaviorName` supports template expressions for per-iteration definitions:

```yaml
- name: greet-${{self.person}}
  forEach: { item: person, in: "${{ inputs.people }}" }
  task:
    type: behavior
    behaviorType: "@test/greeter"
    behaviorName: greeter-for-all
    methodName: greet
    inputs:
      greeting: Hello
      name: ${{ self.person }}
```

Use a fixed `behaviorName` (like `greeter-for-all`) to share one definition
across all iterations, or a template `behaviorName` for per-iteration
definitions.

## When to Use `behavior` Instead

Use `behavior` only when the definition needs persistent, managed configuration:

- CEL expressions in global arguments (vault refs, cross-behavior data refs)
- Version-controlled definition files committed to the repo
- A shared definition referenced across multiple workflows
