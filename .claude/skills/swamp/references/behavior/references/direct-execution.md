# Direct Type Execution

The default way to run methods. Pass inputs at runtime without managing
definition YAML files — the right choice for dynamic inputs, scripts, CI,
workflows, and any case where you don't need a persistent definition.

## CLI Syntax

```bash
swamp behavior run @<type> <method> <name> --input key=value
```

```bash
swamp behavior run @command/shell execute my-shell --input 'run=echo hello'
swamp behavior run @test/greeter greet my-greeter \
  --input greeting=Hi --input name=World
```

## How It Works

**First run:** auto-creates a definition named `<name>` with the given type in
`.swamp/auto-definitions/`. Inputs are routed between global arguments and
method arguments using the type's Zod schemas — method args take precedence on
ambiguous keys, unknown keys are rejected.

**Subsequent runs:** finds the existing definition, verifies the type matches
(safety check), and runs. No new definition created.

**Give every global argument each run.** Giving some replaces the whole stored
set, so one you leave out (such as `force=true`) no longer applies. Giving none
keeps the stored set.

**A definition in `models/`** (from `behavior create`) keeps its own global
arguments. One you give applies to that run only, and the stored ones fill in
the rest. Use `swamp behavior edit` to change it for good.

## Storage

Auto-created definitions live in `.swamp/auto-definitions/{type}/{name}.yaml`.
They exist for data ownership boundaries — giving behavior data a home without
requiring a hand-authored definition file.

- Not git-tracked (local runtime state)
- Left out of plain `swamp behavior search` and `list`, which would otherwise
  fill up with them; `--auto` includes them, and `--state` always does. Such a
  result has `autoCreated: true`
- A name runs the behavior under `models/` when an older swamp left both under
  it; `swamp doctor datastores` lists such pairs
- Findable by name for `behavior get`, `behavior run`, workflows
- `swamp behavior get` shows `Auto-created: yes` for these definitions
- Synced via datastores when configured (shared across team)
- On a datastore that syncs a local cache (S3, GCS, Azure), a run or `get` that
  finds no local definition fetches it from the datastore before creating one,
  and a first run pushes the definition it creates
- A run refuses to create a definition (`behavior_orphaned`) when data for the
  name is recorded under an id no definition holds;
  `swamp behavior reconnect
  <name>` binds the name back to that id

## Input Routing

When the type declares both `globalArguments` and method `arguments` schemas,
`--input` values are automatically split:

1. Keys matching the method's `arguments` schema → method arguments
2. Keys matching the type's `globalArguments` schema (not in method) → global
   arguments
3. Keys in neither schema → rejected with error listing valid keys

## When to Use `behavior create` Instead

Use explicit `behavior create` when you want to:

- Manage values in the definition file (edit with `behavior edit`)
- Version-control the definition in git
- Use CEL expressions in global arguments
- Share a definition across multiple workflow steps
