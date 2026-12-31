---
audience: maintainer, extension-author
last-verified: 2026-10-13 @ af0b027f
---

# Behaviors

A behavior in swamp is defined by a _type_. A behavior is instantiated by
creating a _definition_, whose global arguments are set statically or
dynamically through _inputs_. An instantiated _behavior_ is used by calling its
_methods_, which _output_ their results and can store _resources_ and _files_.
Each method declares its own _arguments_ schema and, at execution time, receives
the global and per-method arguments merged.

Resources are structured data with a schema; files are raw content with a
content type. Both are immutable, have a _lifetime_, can be _tagged_ with
capabilities, and store the _definition_ that created them, so the behavior can
be instantiated from the data it produces. Only a behavior instantiated with the
same definition as the original data can write that data again.

## Glossary

Behavior is the product term for what swamp used to call a model. The rename is
in the words people and agents read. The code and every stored format keep the
model name.

| Old term         | Term                |
| ---------------- | ------------------- |
| model            | behavior            |
| model type       | behavior type       |
| model definition | behavior definition |
| model output     | behavior output     |
| model method     | method              |

## Compatibility

Every `swamp model` command keeps working. `swamp behavior` (alias
`behaviour`) is the preferred spelling of the whole command set
(swamp-club#3265, swamp-club#3331):

- `swamp behavior run`, for `swamp model method run` and
  `swamp model @<type> method run`.
- `swamp behavior create`, `get`, `edit`, `delete`, `validate`, `evaluate`,
  `search` and `cancel`, for the `swamp model` command of the same name.
- `swamp behavior describe`, for `swamp model method describe`.
- `swamp behavior history` and its `get`, `search` and `logs`, for
  `swamp model method history`.
- `swamp behavior output` and its `get`, `search`, `logs` and `data`, for
  `swamp model output`.
- `swamp behavior type describe` and `type search`, for
  `swamp model type describe` and `swamp model type search`.

There is no `method` level under `swamp behavior`. Each pair is built by one
command factory and shares one application path, so the arguments, options,
JSON output, exit codes, error messages and the serve requests are the same.
Only the help text and the words in human-readable output differ: the
behavior spelling says "behavior", and the legacy spelling keeps saying
"model". Each legacy command's help ends with its preferred spelling.
Argument names in help follow the spelling too: `behavior_id_or_name`,
`behavior_or_type` and `output_id_or_behavior_name` under `swamp behavior`,
`model_id_or_name`, `model_or_type` and `output_id_or_model_name` under
`swamp model`. They are positional, so a script passes the same values.
Shell completion offers the `behaviour` alias in zsh and PowerShell only: the
bash and fish scripts Cliffy generates leave command aliases out, though typing
`swamp behaviour` works in every shell. Cliffy has no PowerShell generator, so
swamp generates that script itself (`src/cli/commands/completion_powershell.ts`). Arguments under `swamp behavior`
complete through the `behavior_name` and `behavior_type` completion types,
and the `swamp model` tree keeps `model_name` and `model_type`
(swamp-club#3410). All four stay registered with the same completions, so an
installed completion script keeps working whichever names it calls.
Telemetry records each `swamp behavior` command in its `swamp model` form and
keeps the typed word in `commandSpelling` (see `design/operations.md`).

Outside the two trees, every `--model` flag is spelled `--behavior` with
`--model` as its alias: `data get`, `list`, `versions`, `delete`, `rename` and
`search`, `report get` and `search`, and `datastore lock release`
(swamp-club#3410). Both spellings fill one option, and the value sent to serve
or stored is the same. The positional that names a behavior on those `data`
commands is `behavior_id_or_name`; a script passes the same values.

These names stay `model`, because existing repos, workflows, extensions and
scripts depend on them:

- The `models/` and `.swamp/auto-definitions/` directories.
- JSON output keys and error codes, such as `model_not_found`.
- Audit actions as stored, such as `model.method.run`.
- The serve protocol, and grant selectors such as `model:<type>`.
- The deprecated CEL form `model.<name>.resource...`.
- The workflow step type `model_method` and its `modelIdOrName`, `modelType` and
  `modelName` fields.
- The extension export `export const model`, the `extensions/models/` directory
  and the manifest `models:` key, which swamp keeps writing and an extension
  archive keeps using.
- Extension API names, such as `context.runModel`.
- Code names, such as the `ModelType` and `ModelRegistry` classes,
  `src/domain/models/`, libswamp names and log categories like
  `["model", "get"]`.
- `swamp serve --restricted-model-types`, which has no behavior spelling: a
  new flag name for a security setting would be one more thing to audit.
- The equivalent query `data get` prints, such as
  `model("my-server") && name == "state"`, so the line it prints runs on any
  swamp release that has `data query`.

Some of these names also accept a behavior spelling where people write them
(swamp-club#3334, swamp-club#3338):

- The workflow step type `behavior`, with `behavior`, `behaviorType` and
  `behaviorName`. See "Model spelling" in [workflows.md](./workflows.md).
- The grant selector `behavior:<pattern>`. See "Resource selectors" in
  [../enablers/access-control.md](../enablers/access-control.md).
- Audit filters and rules that name a `behavior.*` action or a `behavior:`
  resource. See "Behavior spelling" in
  [../enablers/serve-audit.md](../enablers/serve-audit.md).
- The extension export `export const behavior`, the `extensions/behaviors/`
  directory and the manifest `behaviors:` key. See "Behavior Spelling" in
  [extensions.md](./extensions.md).
- `extension source add --only behaviors` and
  `extension search --content-type behaviors`, which mean `models`
  (swamp-club#3410). `.swamp-sources.yaml` and the registry keep `models`.
- `report search --scope behavior`, which means the `model` scope. See
  [../enablers/reports.md](../enablers/reports.md).
- `data search --owner-type behavior-method`, which means `model-method`. See
  [data.md](./data.md).
- `behaviorName` and `behavior("<name or id>")` in `data query`, which
  evaluate as `modelName` and `model(...)`. See
  [../enablers/data-query.md](../enablers/data-query.md).
- The `SWAMP_BEHAVIORS_DIR` environment variable, which names the models
  directory as `SWAMP_MODELS_DIR` does. See "Behavior Spelling" in
  [extensions.md](./extensions.md).

Each is an exact synonym. Swamp translates it to the model form where the value
enters, before it is used or authorized. `behaviour` and other near-misses are
not synonyms. A step type or grant selector spelled that way is refused. Swamp
keeps writing the model form, so older swamp releases can still read what it
wrote. A file or extension written by hand in the behavior spelling needs a
swamp release that accepts it. The other names above accept only the model
form, and any new behavior spelling must follow the same rules. The synonyms
are listed in `src/domain/terminology/behavior_aliases.ts`.

## Type

Every behavior has a unique _type_, named after the thing it manages. For
example, a behavior that manages AWS VPCs through the Cloud Control API is named
'AWS::EC2::VPC', because that is the Cloud Control API's name for it. Types
should map semantically to the domain.

A type must start with a domain identifier. For example:

- AWS: AWS::EC2::VPC, AWS::Budget::Budgets
- Docker CLI: docker run, docker pull
- Azure: Microsoft.Resources/resourceGroup

Each type also has a normalized form that maps special characters to
directories, such as 'aws/ec2/vpc', 'docker/run' or
'microsoft/resources/resourceGroup'.

## ID

Each behavior instance has a unique uuidv4 ID.

## Version

Each behavior type has a **CalVer** version, `YYYY.MM.DD.MICRO` (e.g.
`"2025.01.15.1"`, `"2025.06.01.3"`). The micro counter allows several bumps per
day and resets each new date.

Comparison splits on `.`, compares the first three segments as zero-padded
strings and the fourth as a number. This is the `CalVer` value object in
`src/domain/models/calver.ts`.

Behavior types must support data written by all earlier versions, but not by
later ones.

## Migration

**Upgrade functions** migrate a behavior's definitions from one version to the
next. Each behavior type declares an ordered list of `VersionUpgrade` entries,
one per version transition. When a definition's `typeVersion` is behind the
type's current `version`, the chain runs every applicable upgrade in order,
transforming global arguments at each step.

Upgrades are lazy. They run when a method executes, not when the definition
loads.
`DefaultMethodExecutionService.executeWorkflow()`
(`src/domain/models/method_execution_service.ts`) runs them through
`DefinitionUpgradeService` (`src/domain/models/definition_upgrade_service.ts`).
The upgraded definition is saved, so each upgrade runs only once.

Validation reads static global arguments the way the next method run will.
`DefaultModelValidationService` (`src/domain/models/validation_service.ts`)
applies the same chain to an in-memory copy before it checks global arguments
and runs pre-flight checks, and never saves it. That covers both
`swamp behavior validate` and the check before each workflow step, so a stale
definition is not refused before the run that would migrate it. The check
before a step, like `validate --method`, reads the global arguments and the
step's own method only, so another method's problems never fail it (see
`design/enablers/expressions.md`, swamp-club#3726). An upgrade that
throws fails the Global arguments item. Arguments holding a swamp expression are
not upgraded in validation: the run upgrades their evaluated values, and the
schema check skips them until then (swamp-club#3196).

Only `swamp behavior validate` requires every required global argument: a field
absent from a definition in `models/` that has no default and is not optional
fails the Global arguments item, even when other fields hold expressions. An
auto-definition is exempt, and so are the check before a workflow step and the
method run itself, which stay lenient so direct type execution can make
instances with only some global arguments (the `requireGlobalArguments` option
of `ModelValidationOptions`).

That save happens on whichever method runs first, including one that only reads.
It changes the definition file and nothing else about it, and the run logs it.
`YamlDefinitionRepository.save()` keeps the file's own text wherever its value
is unchanged (swamp-club#3502). When only scalar values changed — the usual case
for an upgrade, which bumps `typeVersion` — they are rewritten in place and
every other byte of the file is kept. Any other change is merged onto the file's
parsed YAML document: an unchanged subtree, list or alias keeps its comments,
anchors and quoting, while a list whose value changed is rewritten without the
comments inside it. Merging onto an anchored map that one of its aliases no
longer shares expands that alias. Whatever the path, the written file always
reads back as the saved data. The same holds when the save also moves the file —
a legacy `<id>.yaml` migrating to `<name>.yaml`, which the run logs, or a rename
— and a file that moves with no change to its data is carried over
byte-for-byte. A save whose data matches the file already at its path writes
nothing.

### Who May Advance `typeVersion`

`typeVersion` records the behavior type version a definition's global arguments
were written or migrated for. Only two things may set it:

1. **Creation**: `behavior create`, direct type execution, and the internal
   grant and server-token definition writers set it to the registered type's
   version.
2. **`DefinitionUpgradeService`**, when it migrates the arguments.

Persistence must never set it. `YamlDefinitionRepository.save()` used to
overwrite `typeVersion` with the registered type's version on every write. That
marked a stale instance as current without migrating its arguments. The upgrade
service stops once `typeVersion` is at or above the type version, so no later
upgrade chain could ever migrate that instance (swamp-club#900).

An architecture fitness test pins the rule that every `Definition.create` call
site supplies the field (`integration/definition_type_version_rules_test.ts`).
A test that runs the creation paths would not catch a regression, because the
paths that relied on the old persistence code are for behavior types with no
upgrade chain.

### Staleness

`resolveStaleness` compares a definition's recorded `typeVersion` with the
registered type's version and upgrade chain
(`src/domain/definitions/definition_staleness.ts`). It returns one of five
states:

| State        | Meaning                                                                         |
| ------------ | ------------------------------------------------------------------------------- |
| `current`    | Written or migrated for this type version.                                      |
| `upgradable` | Behind, and the upgrade chain covers the gap. The next method run migrates it.  |
| `stranded`   | Behind, and no upgrade covers the gap. The extension must ship a `VersionUpgrade`. |
| `unknown`    | No `typeVersion` recorded. Nobody said which version the arguments were written for, so the chain does not run. |
| `invalid`    | A `typeVersion` is recorded but does not parse as CalVer. Method runs against it fail. |

`behavior get` reports `typeVersion`, `currentTypeVersion` and `staleness` in
both output modes. A method run warns once when an instance is `stranded`, and
once when it is `unknown` *and* the type declares an upgrade chain. An unstamped
definition is only worth mentioning when there is a chain it is declining to
run; without one the warning would fire on every run of every hand-written
definition. `resolveStaleness` never throws. `behavior get` is the command you
reach for to diagnose a broken definition, so it has to survive the file it is
describing. Refusing to act on an `invalid` version is
`DefinitionUpgradeService`'s job.

### Upgrade Rules

- Upgrades must be ordered chronologically by `toVersion`
- The last upgrade's `toVersion` must equal the type's current `version`
- Upgrade functions are pure global argument transforms (old args → new args)
- Upgrades are forward-only; there is no downgrade path

### Example

A behavior type starts at `"2025.01.15.1"` with one `message` global argument.
`"2025.06.01.1"` adds a `priority` field with a default. `"2026.02.09.1"`
renames `message` to `content`:

```typescript
import { z } from "zod";

export const model = {
  type: "acme/notifier",
  version: "2026.02.09.1",
  globalArguments: z.object({
    content: z.string().min(1),
    priority: z.enum(["low", "medium", "high"]),
  }),
  upgrades: [
    {
      toVersion: "2025.06.01.1",
      description: "Add priority field with default 'medium'",
      upgradeAttributes: (old) => ({ ...old, priority: "medium" }),
    },
    {
      toVersion: "2026.02.09.1",
      description: "Rename 'message' to 'content'",
      upgradeAttributes: (old) => {
        const { message, ...rest } = old;
        return { ...rest, content: message };
      },
    },
  ],
  methods: {
    send: {
      description: "Send a notification",
      arguments: z.object({}),
      execute: async (args, context) => {
        const globalArgs = context.globalArgs;
        const handle = await context.writeResource("result", "result", {
          sent: true,
          content: globalArgs.content,
          priority: globalArgs.priority,
        });
        return { dataHandles: [handle] };
      },
    },
  },
};
```

If a definition was created at `"2025.01.15.1"` with `{ message: "hello" }` and
the type is now at `"2026.02.09.1"`, running a method will:

1. Apply upgrade to `"2025.06.01.1"`: `{ message: "hello", priority: "medium" }`
2. Apply upgrade to `"2026.02.09.1"`: `{ content: "hello", priority: "medium" }`
3. Persist the definition with `typeVersion: "2026.02.09.1"` and new global
   arguments
4. Execute the method with the merged arguments (global + per-method)

### Absent, Present and Malformed

`typeVersion` has three readings, and they are deliberately kept apart
(swamp-club#2412).

**Absent** means nobody said which version the arguments were written for. The
chain does not run, and nothing stamps the definition. This is the only safe
reading. Absence cannot tell arguments that predate the chain from arguments
that already have the current shape, and running the chain over the second kind
transforms them twice and corrupts them. A run against a type that declares a
chain warns, so the skip is visible, and the fix is one line of YAML: record the
version the arguments were written for and the ambiguity is gone.

**Valid CalVer** takes the normal path.

**Anything else** is malformed, and `DefinitionUpgradeService` raises a
`UserError` instead of running. Someone meant to say something and got the
format wrong. Ignoring what they wrote is the same defect as corrupting it
silently. The schema turns a number into its string form rather than discarding
it, so the value survives for `behavior get` to name. Rejecting it at the Zod
boundary would make the definition unloadable by the very command you would use
to diagnose it.

The CalVer rule therefore appears at three layers with three postures. It is
written once, as `CalVer.isValid`, so they cannot drift:

| Layer | Posture |
| ----- | ------- |
| `DefinitionSchema` | Permissive. The value survives into the definition so it can be reported. |
| `ModelValidationService` | Reports. A `Type version` item fails in `behavior validate`, and `behavior edit` gives the same warning when it writes. |
| `DefinitionUpgradeService` | Refuses. A method run against a malformed version fails. |

Detection deliberately does not live in `YamlDefinitionRepository.save()`. That
would guard only the paths where swamp itself wrote the value, which would
already be well formed, and would miss the git-tracked file someone edited by
hand, which never passes through `save()` at all. `behavior edit` checks after a
blocking editor exits and after a stdin write. A non-blocking editor returns
before the person has typed anything, so there is nothing to check yet.

A stdin write does not rename. The piped body carries a `name`, and a body
written for one behavior is easily piped at another, so `behavior edit` refuses
a stdin update whose `name` differs from the stored one unless `--allow-rename`
is passed, and refuses a name another behavior holds even then.
`workflow edit` applies the same rule.

There is no pre-CalVer compatibility path. `typeVersion` was a number for three
days in February 2026, between `#203` and `#230`, and the persistence restamp
removed in swamp-club#900 stamped any such definition to current CalVer on its
first ordinary save. Nothing is left to migrate, and a survivor now fails loudly
with a one-line fix instead of silently receiving a whole upgrade chain.

## Definitions

There are two ways to create a definition:

### Direct Instantiation (`behavior create`)

Use this to manage values in the definition file. Global arguments live in the
YAML, are edited with `behavior edit`, and are version-controlled in git. Good
for static configuration that rarely changes, definitions with CEL expressions
in global arguments, and definitions shared across several workflow steps.

`behavior create` refuses a partial set of literal global arguments, but a
create with none, or with some holding expressions, succeeds and reports the
required fields still absent as `missingGlobalArguments`, so the file can be
filled in afterwards; `behavior validate` fails until they are set.

These definitions live in the repository's top-level `models/` directory, under
a directory for the normalized type. The file is `<name>.yaml` when the name is
filename-safe, for example `models/aws/ec2/vpc/my-vpc.yaml`. Other names fall
back to the legacy `${id}.yaml` form (`resolveWritePath` in
`src/infrastructure/persistence/yaml_definition_repository.ts`).

### Direct Type Execution (recommended starting point)

Use this when every value comes from `--input` at runtime. The definition is
created automatically as a side effect. Good for scripts, CI pipelines,
one-shot CLI calls, and workflow steps where all values are dynamic.

**CLI syntax:**

```sh
swamp behavior run @swamp/aws/ec2/vpc create my-vpc \
  --input region=us-east-1 --input cidr=10.0.0.0/16
```

`swamp model @swamp/aws/ec2/vpc method run create my-vpc` is the equivalent
legacy form and stays supported (see [Compatibility](#compatibility)).

**First run:** `my-vpc` does not exist yet. Swamp creates it with type
`@swamp/aws/ec2/vpc` and runs `create`. The type's schemas route the `--input`
values to global or method arguments; method arguments win on ambiguous keys.

**Inputs are operator-written.** `--input`, `--input-file` and `--stdin` values
are evaluated: a `${{ vault.get(...) }}` in them resolves. `--literal-inputs`
makes them data instead (see `design/enablers/expressions.md`, "Position and
Value Provenance"): they reach the method verbatim, `@` is not read as a file,
and a routed global argument holding expression text is refused before it is
persisted. Over `swamp serve` the client sends it only to a server whose
`server.version` lists the `literal-inputs` capability, asked of the leader
that runs it rather than a follower in front of it.

A type marks a method argument as data with `.meta({ data: true })`: whatever
a caller supplies for it, by any of those routes, over serve or through a
follower, reaches the method verbatim and is stored as the method saw it. Text
written in the definition or a workflow step stays the author's and evaluates.
Global arguments cannot carry the marker; registration refuses it.
`--input-data key=<path>` makes one input data from the caller's side: the CLI
reads the file and the content is never evaluated; a key routed to a global
argument gets the `--literal-inputs` treatment. Over serve the CLI sends the
keys as `dataInputKeys`, only to a leader listing `data-inputs`; a server
honouring the marker lists `data-arguments`. The serve handler skips both
kinds of place when it authorizes input expressions and hands the run exactly
the places it skipped, so nothing it did not check is evaluated.

**Subsequent runs:** Swamp finds `my-vpc`, checks that its type matches
`@swamp/aws/ec2/vpc` (a safety check), and runs. If the routed global arguments
differ from an auto-created definition, it is updated and saved. This way
parameterized workflows that vary inputs per run always use current values. A
run's arguments never change a definition in `models/`.

A run that gives any global argument gives the whole set: a stored one it leaves
out is dropped from an auto-created definition, even when the given ones are
unchanged. A run that gives none keeps the stored set. A global argument the
method's own argument of the same name hides cannot be given through `--input`,
so a run that routes its inputs never drops it. `workflow validate` asks the same
rule (`droppedGlobalArgs`).

**Over a definition in `models/`**, given global arguments apply to that run
only, since someone wrote the stored ones. A given value overrides the one it
names, at the top level; every other stored value still applies. Nothing is
saved, so the next run uses the stored values again, and `behavior edit` is how
to change them for good.

- The run says which arguments were its own (`global_args_run_only`) and its
  output records their names, never their values, in
  `provenance.runOnlyArguments`. Its `definitionHash` is of the stored form with
  the given values, so it matches no stored definition.
- The evaluated definition is saved as after any run, so `--last-evaluated` and a
  resumed workflow run repeat that run's values, run-only ones included.
- When a given value and a stored one break a rule of the type together, the
  error names which came from the run and which from the definition.
- Values of a definition written for an older type version are upgraded before
  the given ones are laid over them. When a stored one holds an expression, that
  upgrade happens during the run and could replace a given value, so the run is
  refused until one without them has upgraded the definition.
- A direct run with `--last-evaluated` leaves given ones unused: it lays nothing
  over the definition and asks no permission for them.
- A step on a remote worker is decided where the run is, before dispatch; the
  worker receives the merged arguments.

**Storage:** Auto-created definitions live in `.swamp/auto-definitions/`, not
`models/`. They give behavior data an ownership boundary without a hand-written
definition file. They are local runtime state, are not tracked in git, and do
not appear in `swamp behavior search` results. `behavior get`, `behavior run`
and workflow references can find them by name. `behavior get` shows
`Auto-created: yes` for them. Saving an existing auto-definition, whether a lazy
`typeVersion` upgrade or `behavior edit`, writes it back to
`.swamp/auto-definitions/`; it never moves into `models/`. They are kept until
removed, unless `.swamp.yaml` sets `garbageCollection.autoDefinitions`, which
removes the idle ones (see [repo.md](../surfaces/repo.md#retention)).

### Tags at Creation

Every path that creates a definition can set its tags: `behavior create --tag`,
`behavior run @type ... --definition-tag`, a workflow step's `definitionTags`
and `runModel` with `definitionTags`. A lifecycle attached with `select.tags`
then applies from the behavior's first method.

Tags are set only by the call that creates the definition. When it already
exists, or a concurrent run created it first, its tags stay as they are and the
run warns if it lacks a requested one, since a lifecycle or grant selecting on
that tag does not apply. `--tag` on `behavior run` is unrelated: it tags the
data the run writes. Definition tags also reach that data.

`creationTagsRefusal` (`src/domain/models/creation_tags.ts`) is the one check
for all of them: string values, no reserved key, no empty value and no
expression text, because the stored definition is read back as authored source.
Over serve the CLI sends tags only to a server listing the `definition-tags`
capability, since an older one would drop them and create the behavior untagged.
An app cannot set them. Who may set which tags is in
[access-control.md](../enablers/access-control.md).

### Choosing Between the Two

| Question                                        | Direct Instantiation | Direct Type Execution |
| ----------------------------------------------- | -------------------- | --------------------- |
| Do you manage values in the definition file?    | Yes                  | No                    |
| Are values passed at runtime via `--input`?     | Sometimes            | Always                |
| Is the definition git-tracked?                  | Yes                  | No                    |
| Does a run with other global arguments save them? | No, that run only  | Yes                   |
| Visible in `behavior search`?                   | Yes                  | No                    |
| Stored in                                       | `models/`            | `.swamp/auto-definitions/` |

### Definition Properties

A Zod 4 schema in the type specifies a definition's valid shape. Core
properties:

- id: the behavior's unique id
- name: a unique human-readable name
- tags: string key-value pairs
- globalArguments: domain-specific data shared by all methods (for example, the
  VPC properties above)

### Input

A definition file can also declare custom inputs as JsonSchema serialized to
YAML. By default, every definition has optional inputs matching all of its
global arguments. A global argument the type marks required becomes a required
input when the static definition omits it. When the definition sets it, the
input is optional and can override it.

CEL expressions can read custom input values.

## Instance

A behavior is instantiated by passing its definition to the type's constructor.
Hashing the definition gives an instantiation id. With that id and a record of
the definition, the behavior can always be re-instantiated. This is an instance
of a behavior.

## Methods

Methods are called on instantiated behaviors. Each method declares a required
`arguments` Zod schema for its per-method arguments. At execution time, its
`execute` function receives the merged arguments (the definition's global
arguments plus per-method arguments) first and a `MethodContext` second.
`MethodContext` includes `globalArgs`, `definition` metadata (id, name, version,
tags), `methodName`, and an optional `redactor` (`SecretRedactor`) that strips
vault secrets from output. Its `definitionRepository` lets a method or check see
a behavior that has a definition but no data; its lookups take a type string or
a `ModelType`, as `dataRepository` does.

If the `arguments` schema is a `z.record()` rather than `z.object()`, global
arguments are not merged in; the method gets only per-method arguments. This
keeps global argument fields out of the open-ended record. Global arguments stay
available through `context.globalArgs`.

Data a method writes is tracked with the method invocation and the definition
needed to re-instantiate the object.

Each invocation records an output: the data written, the status, and how the
method was called.

Methods can also instantiate a behavior, from an existing definition by name or
a definition passed directly, and invoke its methods. This uses
`context.runModel()`.

### Cross-Behavior Invocation (`context.runModel`)

`context.runModel(options)` lets a method invoke another behavior's method
during its own execution and use the result inline. Two calling conventions:

```typescript
// Call an existing definition by name
const result = await context.runModel({
  definition: "my-vpc",
  method: "read",
});

// Direct type execution (auto-creates definition)
const result = await context.runModel({
  modelType: "aws/ec2/vpc",
  name: "my-new-vpc",
  method: "create",
  arguments: { cidrBlock: "10.0.0.0/16" },
});
```

Returns a discriminated result:

- `{ ok: true, resources: DataHandle[] }` on success
- `{ ok: false, error: { message, stack? } }` on failure

**Argument routing:** The target type's Zod schemas route the `arguments` object
between globalArguments and method arguments. Method arguments win on ambiguous
keys. Unknown keys return `{ ok: false }`. Routed values of both kinds apply to
that invocation and are never saved to an existing definition. For direct type
execution, only global-arg values are saved in the auto-created definition.

Unlike CLI `--input`, `arguments` are not author-written: they come from
extension code at run time. They are applied after the target definition is
evaluated, as literal values, and are never evaluated as expressions. A
global-arg value holding `${{ ... }}` text that swamp could evaluate (any text
reading a swamp namespace such as `vault`, `data`, `self` or `inputs`, or that
swamp cannot attribute) returns `{ ok: false }` before anything is saved. The
check fails closed and reaches values nested inside object-typed arguments:
`${{ }}` text that does not parse, and expressions that read no namespace at all
(`${{ 1 }}`), are refused too. Another templating system's text, such as
`${{ github.sha }}`, passes through.

`definitionTags` on a call by type and name are set on the definition when the
call creates it (see [Tags at Creation](#tags-at-creation)).

A call by type and name that creates the definition saves its global-arg
values, and a saved definition is read back as authored source. Each
occurrence is saved inside a `literal()` call of its own, so every later load
hands the method the same text and evaluates nothing inside it (see
[Position and Value Provenance](../enablers/expressions.md#position-and-value-provenance)).
`${{ true || github.sha }}` reaches the method as that text, on the call that
creates the definition and on every run after it. Expression text in a
sensitive global argument is refused there, with the value withheld, since
saving it would write any constant inside it in cleartext.

**Data ownership:** When behavior X calls behavior Y, Y's writes belong to Y's
definition, not X's. This holds whether Y runs standalone, from a workflow or
inside X.

**Failure semantics:** Y's failure reaches X as `{ ok: false }`, and X decides
how to handle it. Data X and Y already saved stays.

**Locking:** The nested run takes Y's per-behavior lock before Y's method
runs, as a workflow step does, so it serializes with any other run on Y. It
pushes Y's writes under that lock and releases it before X resumes. When the
call chain already holds Y's lock (X calling a method on its own behavior, or
on the behavior of a run further up the chain), the nested run uses that lock
instead of waiting on itself. A call by type and name that finds no definition
creates one under the per-name create lock a direct run and a workflow step use
(`withCreateLock` on the definition repository), looking the name up again
inside it, so overlapping first calls share one definition and its one lock.
First calls from two checkouts of one datastore share one too: the commit of the
second is refused, and it uses the first's definition (see "The commit decides
who owns a name" in [datastores](../enablers/datastores.md)). A
lock that cannot be taken within the lock timeout returns `{ ok: false }`: two
behaviors whose methods call each other fail this way rather than hang. The
lock comes from the `nestedRunLock` the
run's `ModelInvocationService` is built with;
`integration/model_lock_scope_rules_test.ts` pins the sites that supply it. In a
child `swamp` process the call chain does not reach the parent's, so a nested
run on a behavior the parent run holds is refused when that run waits for the
child (see "Per-behavior acquires in
a child" in [datastores](../enablers/datastores.md)).

**Depth and cycle limits:** At most 10 levels deep, matching workflow nesting.
Cycles are detected through an ancestor chain of `(modelType, method)` pairs.
At most 100 total `runModel` calls per top-level execution, matching follow-up
action limits.

**Vault isolation:** The caller's `VaultSecretBag` is not passed to the nested
behavior. Each nested execution evaluates its target definition's CEL and
runtime (`vault.get`, `env`) expressions as a standalone run of that definition
does, into its own bag, which its own delivery loads, within the caller's vault
access scope: a workflow's
`vaults` list and a serve principal's grants still apply. The evaluated
definition is not persisted. Wherever the standalone run would fail — a refused
vault, a missing key, a failed expression in the invoked method's arguments —
the call returns `{ ok: false }`. Resolved sensitive values are registered with
the caller's run redactor.

**Runtime authorization:** A behavior may call any installed behavior, from
any extension or collective, with no manifest declaration. Extension code
already runs in the swamp process with its permissions, so a manifest rule would
bind only well-behaved callers. The bounds are the caller's vault access scope,
serve's step grants under `--steps-require-explicit-grant` (each `runModel`
call is judged against the run's triggering principal), cycle detection and the
depth and breadth limits. Manifest `dependencies` only make a pull install the
extensions a caller needs; a call to a collective type that is not installed
returns `{ ok: false }` with a hint to install it and declare it.

**Caller identity:** The nested run's context carries `calledBy`: the calling
behavior's `modelType` (normalized) and `modelName`, and the calling `method`,
under `kind: "behavior"`. `ModelInvocationService` builds it from the caller's
own context, never from arguments, global arguments, tags or the `runModel`
options, and freezes it. It names the immediate caller only, and is absent from
a run that a person, a workflow step, a trigger or a timer starts. A method can
use it to accept only some callers. It should refuse in its body, because a run
flag can skip pre-flight checks and `behavior validate` runs them with no
caller. The field tells a method who called it; it does not guard against
extension code, which is trusted in the swamp process (see **Runtime
authorization** above).

**Remote execution:** A method on a remote worker can call `context.runModel()`.
The nested run happens on the orchestrator, in the calling step's context, with
the rules above. A worker cannot target swamp's own types or `command/shell`, or a type that is not installed,
and a `--remote-only` serve refuses every nested run. See
[Nested runs from a worker](../enablers/remote-execution.md#nested-runs-from-a-worker).

**Output lineage:** A nested invocation that starts saves a `ModelOutput` record
for its target with `triggeredBy: "model"`, a `parentOutputId` pointing to the
caller's output, and `callerExtension` for provenance tracking; a call refused
before the run starts (an unknown target, a failed expression, a lock timeout, a
depth or cycle limit) saves none. The record and the target's data carry the
caller's `initiatedBy` and, under a workflow step, its workflow, run, job and
step, so nested data is found with the run that produced it. They do not carry
the step's `source` tag: nested data is not the step's own output. The caller's
runtime tags and the workflow's own tags pass down with them, and nested data
with a `workflow` or `job` lifetime expires with the caller's run. A caller's
run ends only after every nested run it started has ended, awaited or not, so a
nested run never outlives its caller; a `runModel` call made after the caller
ended is refused. Each nested run that saves a record also has a tracker row of
its own, under the process it runs in, completed with how it ended: when that
process dies, the orphaned-run cleanup (`run doctor --fix`, a cancel, serve's
boot) settles the nested record from its own row as it does any other method
run, whatever became of its caller's row, and `run doctor` counts it. A `model
cancel` that picks a nested run's row stops the process it runs in, so its
caller, and any workflow run that process drives, stops with it; the command
names each run it stops alongside (`alsoStopped` in JSON). Cancelling a run
whose process is already dead also cancels every method run that process left
running, its nested runs among them (`alsoCancelled`); one whose behavior lock
another process holds, one whose record cannot be saved, and the process's
workflow runs are named as left for `run doctor --fix` (`alsoLeft`). One that
ran on another host carries a `hostname` there, since `run doctor` leaves it
alone: `swamp workflow cancel --run <id>` settles such a workflow run. With
`--all`, a run still going in another container or on another host is left
running and listed under `notCancelled`, each with its `id`, `type`, `method`,
`status` and `reason`; the array is always present.

### Execution Identity

Every method execution records `bundleFingerprint` on `ExecutionProvenance`: the
SHA-256 source fingerprint of the extension bundle that produced the output.
This is the one piece of execution identity that only core can provide.
`definitionHash` and `modelVersion` cover the definition content and type
version, but neither proves which code ran.

The field is optional. Old outputs without it still parse, and built-in behavior
types, which have no extension bundle, leave it undefined. A lifecycle consumer
can store the fingerprint with its evidence and compare it with the current
invocation to decide whether an interrupted run can safely resume.

### Workflow Gate Control (`context.approveWorkflowGate`, `context.rejectWorkflowGate`)

`context.approveWorkflowGate(options)` and `context.rejectWorkflowGate(options)`
let a method approve or reject a suspended workflow's `manual_approval` gate
without spawning a child `swamp` process. This supports webhook-driven
approvals, scheduler-driven gates and other in-process automation.

```typescript
// Approve a suspended gate
const result = await context.approveWorkflowGate({
  workflowIdOrName: "deploy-pipeline",
  stepName: "prod-approval",
  reason: "Approved via Linear webhook",
});

// Reject a gate
const result = await context.rejectWorkflowGate({
  workflowIdOrName: "deploy-pipeline",
  stepName: "prod-approval",
  reason: "Reviewer rejected",
});
```

Returns a discriminated result:

- `{ ok: true, runId, workflowName, stepName, approved, decidedBy }` on success
- `{ ok: false, error: { message } }` on failure

**Approve** marks the step succeeded and saves the run. The workflow stays
suspended until resumed with `swamp workflow resume`.

**Reject** marks the step failed, fails the job and completes the run as failed.
No resume is needed.

**`decidedBy` is auto-populated** from the calling behavior's definition name
and method name (e.g. `model:webhook-handler/on_comment`). Extensions cannot
override it; this is enforced for audit integrity.

**Remote execution:** Not available on remote workers. Returns `{ ok: false }`
with an actionable error message.

## Pre-flight Checks

Pre-flight checks are optional guards that run automatically before any
_mutating_ method invocation. A method's kind is its `kind` field or, if
omitted, is inferred from its name by `inferMethodKind()`
(`src/domain/models/model.ts`):

- `create`
- `get`/`read`/`describe`/`show` → `read`
- `update`/`patch` → `update`
- `delete`/`destroy`/`remove` → `delete`
- `list`/`search`/`find` → `list`

The `read` and `list` kinds do not trigger checks; every other kind does. Names
not in this list (e.g. `sync`) infer no kind, so they default to mutating. Set
`kind: "read"` or `kind: "list"` to suppress checks for them.

`type describe`, `get` and `method describe` report each method's resolved
`kind` and a `kindSource` of `declared`, `inferred` or `none`, computed by
`resolveMethodKind()` from the same rule, so agents and permission hooks see
the kind swamp acts on.

Checks let behaviors enforce invariants (policy constraints, dependency
readiness, quota availability) before execution begins, which avoids
half-completed operations.

### CheckDefinition

Each check is a named entry in the behavior type's optional `checks` field
(`checks?: Record<string, CheckDefinition>`):

```typescript
interface CheckDefinition {
  description: string;
  labels?: string[];
  appliesTo?: string[];   // method names; if omitted, applies to all mutating methods
  execute: (context: MethodContext) => Promise<CheckResult>;
}

interface CheckResult {
  pass: boolean;
  errors?: string[];
}
```

`execute` receives the same `MethodContext` as a method's execute function,
with two differences:

- `writeResource` and `createFileWriter` are not available. Checks only
  inspect state; they produce no data output.
- `unresolvedMethodArgs` is populated with the method's arguments merged
  over filtered global arguments. Global args containing unresolved `${{ }}`
  expressions are excluded. This lets per-method checks confirm that required
  arguments are present before execution begins.

The step's `vault.get()` values are loaded once per attempt, before the
checks run, and the checks and the method share that loaded bag as
`context.vaultSecrets`: `globalArgs` holds the values, while
`unresolvedMethodArgs` keeps the sentinels, for a secret authored under
`globalArguments` as for one under the method: the merge is built before the
values are written into the global arguments, and the parsed values of its
other globals are laid under it after validation
(design/enablers/typed-secrets.md Section 6.3). A load that fails fails the step
before any check runs (design/enablers/typed-secrets.md Section 3.3). In a
typed run (the internal typed-secrets option, Section 10.3), the boundary
first refuses a secret at a destination that takes none: a field marked
`.meta({ secrets: "refuse" })` in the global or merged arguments, then the
method's own optional `refuseSecretDestinations` hook for a local placement,
all before any load (Section 6.3), so a refused attempt reads no vault.

In a typed run `swamp behavior validate` delivers its pre-flight check
arguments through the same step (`deliverStepSecrets`): the checks receive the
global arguments with their values, the merge with its sentinels as
`unresolvedMethodArgs`, and the loaded bag, and a refused destination or a
failed load fails every applicable check. With the option off, validate
resolves the global arguments inline as before.

```typescript
// Example: validate a method argument in a pre-flight check
checks: {
  "spec-required": {
    description: "Forward requires a spec argument",
    appliesTo: ["forward"],
    execute: async (context) => {
      if (!context.unresolvedMethodArgs?.spec) {
        return { pass: false, errors: ["forward requires a `spec`"] };
      }
      return { pass: true };
    },
  },
},
```

### isMutatingKind

The `isMutatingKind(kind: MethodKind | undefined)` helper
(`src/domain/models/model.ts:733`) takes the method's kind, not its name. It
returns `true` for everything except `"read"` and `"list"`, including
`undefined` (unrecognized names). It is used internally to decide whether to
run checks, and how a run holds its behavior's lock (`methodRunLockMode`). A
mutating run holds the lock throughout. A read or list run takes no lock while
it runs (swamp-club#1992), except in team mode on a v3 datastore, where it
locks for the run (swamp-club#4578): another member's lease there would refuse
a lockless save, or a holder would take its version. On a v2 extension datastore it still pulls the
behavior before it runs and takes the lock briefly afterwards to publish what
it wrote, so a `get` that refreshes its resource reaches the datastore
(swamp-club#3934). That publish never waits on a writer: while another run
holds the lock it leaves its data for the next run that locks the behavior on
the same host to publish. When another clone wrote the same data version
during the run, the datastore keeps that clone's copy and the run logs a
warning rather than failing (`DataVersionConflictError`); so does a run
whose credentials the datastore refuses, such as read-only ones, which
keeps its data on this host. In JSON mode the result names such versions
in `unpublishedVersions`. See "Lock Lifecycle" in
`design/enablers/datastores.md`.

### Labels and appliesTo

**Labels** group checks for selective skipping. Common conventions:

- `policy`: business rules and constraints (value validation, allowed values)
- `live`: checks that make live API calls (quota, existence checks)
- `dependency`: cross-behavior dependency validation (required upstream state)

**appliesTo** limits a check to specific methods. Without it, the check runs
before all mutating methods. Use it to scope expensive or irrelevant checks:

```typescript
// Only validate quota before create, not before update or delete
appliesTo: ["create"],
```

### Skip Options

Users can bypass checks at runtime with these run flags (`swamp behavior run`
and `swamp model method run` take the same set):

| Flag                         | Effect                                     |
| ---------------------------- | ------------------------------------------ |
| `--skip-checks`              | Skip all pre-flight checks                 |
| `--skip-check <name>`        | Skip a specific check by name (repeatable) |
| `--skip-check-label <label>` | Skip all checks with a label (repeatable)  |

### Three Common Patterns

1. **Value/policy validation**: inspect `context.globalArgs` for invalid or
   disallowed values. No I/O, always fast.

2. **Cross-behavior validation**: read another behavior instance's stored state
   with `context.dataRepository.getContent` or `findAllForModel`, and verify
   that a dependency exists or is in the right state. Both accept the definition
   name or its UUID, because `buildMethodContext` wraps the repository so names
   resolve to IDs (`src/domain/models/method_context.ts`). Checks do not get
   `context.readModelData`, `context.queryData` or `context.runModel`. Only
   `InProcessExecutor` binds those, for method execution.

3. **Live API checks**: call an external API to verify quota, existence or
   reachability. Label these `live` so users can skip them offline.

### Extension Checks

Extensions can add checks to existing behavior types through the optional third
parameter of `modelRegistry.extend()`:

```typescript
modelRegistry.extend("aws/ec2/vpc", {}, {
  "no-cidr-overlap": {
    description: "Ensure CIDR does not overlap",
    labels: ["policy"],
    execute: async (context) => { return { pass: true }; },
  },
});
```

A check whose name conflicts with a check already on the target type throws an
error at registration. Extension checks use the same `CheckDefinition`
interface and take part in all check selection mechanisms.

### Definition-Level Check Selection

Definition authors can choose which checks run with a `checks` field in the
YAML definition:

```yaml
checks:
  require:
    - no-cidr-overlap
  skip:
    - slow-api-check
```

- **`require`**: these checks ignore the `--skip-checks`,
  `--skip-check <name>` and `--skip-check-label <label>` CLI flags. They still
  respect `appliesTo` method scoping.
- **`skip`**: these checks are always skipped. `skip` wins over `require` if a
  check appears in both.
- Validation (`behavior validate`) warns on require/skip overlap and errors if a
  referenced check does not exist on the behavior type.

### behavior validate Integration

`swamp behavior validate` runs checks as part of validation. It runs all checks
regardless of `appliesTo`, so validate surfaces the same errors method
execution would. The checks receive the global arguments parsed by the type's
schema as a method run gives them: defaults, coercions and transforms applied,
and a field still holding an unresolved expression left as written. It honors
definition-level `skip` lists as well as CLI flags. Two flags narrow which
checks run:

- `--label <label>`: only checks with this label
- `--method <method>`: only checks that apply to this method (skips checks whose
  `appliesTo` excludes it)

## Data

Behaviors produce two kinds of output data: **resources** and **files**.

### Resources

Resources are structured data with a Zod schema, such as external resource
state, API responses or any structured output. They are declared in the type's
`resources` field and written with `context.writeResource()`.

Resources are auto-tagged with `type: "resource"`.

### Files

Files are raw content with a content type (MIME type), such as file artifacts,
logs or any binary/text output. They are declared in the type's `files` field
and written with `context.createFileWriter()`. A file can be marked
`streaming: true` for line-oriented output, which replaces the old dedicated
log type.

Files are auto-tagged with `type: "file"`.

### Common Properties

Resources and files share these properties:

- A unique name (the spec name, declared in `resources` or `files`)
- A unique id for the data
- The full definition of the behavior that wrote the data, so a behavior can be
  re-instantiated to operate on it
- A lifetime: how long the data persists. It can be a duration string (1h, 5m,
  10d, 1mo, 10y). "ephemeral" stores the data only for the method invocation or
  workflow execution. "infinite" stores it forever. There are two special
  lifetimes:
  - Job: the data persists only while the job that created it exists/is running
  - Workflow: the data persists until the workflow that created it exists/is
    running
- A garbage collection setting: how many versions to store. It takes the same
  values as lifetime, or a raw integer for a specific number.
- A set of tags that mark data for human indexing and later retrieval.
- An optional `display` flag. `display: false` leaves the spec's records out of
  the "Data produced" box that ends `swamp behavior run`, `workflow run` and
  `workflow resume`; the writer stamps them `_swamp.display: hidden`. The method
  still returns the handle, and the run record, `data list` and every `--json`
  output keep the data.
- For a file, an optional `maskSecrets` flag. `maskSecrets: false` stores values
  marked sensitive as they are; without it `***` takes their place.

Data is immutable. Each write to the same spec name creates a new version.
Versions are auto-incrementing integers starting at 1. The latest version can
always be referred to as "latest", and CEL expressions imply it. Old versions
can only be retrieved by a CEL function.

Only a behavior instantiated from the definition that first wrote the data can
write it again. That definition is the data's _owner_.

Datastore paths:

- Raw data: `data/{normalized-type}/{model-id}/{data-name}/{version}/raw`
  (default: `.swamp/data/{normalized-type}/{model-id}/{data-name}/{version}/raw`)
- Metadata:
  `data/{normalized-type}/{model-id}/{data-name}/{version}/metadata.yaml`
- Latest version: a plain text marker file at
  `data/{normalized-type}/{model-id}/{data-name}/latest` holding the version
  number (e.g. `2`)

See [datastores.md](../enablers/datastores.md) for how the datastore path is
resolved.

## Data Output API

Methods write data with two method-context APIs: `writeResource()` for
structured resources and `createFileWriter()` for file artifacts. Data goes
straight to disk, and the method returns lightweight `DataHandle` references.

### Writing Resources

`context.writeResource(specName, name, data, overrides?)` writes structured
resource data and returns a `Promise<DataHandle>`.

```typescript
execute: async (args, context) => {
  const handle = await context.writeResource("result", "result", {
    result: "processed value",
  });
  return { dataHandles: [handle] };
};
```

### Writing Files

`context.createFileWriter(specName, name, overrides?)` returns a `DataWriter`
for file output.

```typescript
execute: async (args, context) => {
  const writer = context.createFileWriter("execution-log", "execution-log");
  const handle = await writer.writeText("Step 1 completed\nStep 2 completed\n");
  return { dataHandles: [handle] };
};
```

### Writer Methods (for `createFileWriter`)

| Method                      | Description                                      |
| --------------------------- | ------------------------------------------------ |
| `writeAll(content)`         | Write complete binary content (`Uint8Array`)     |
| `writeText(text)`           | Write text content (encoded as UTF-8)            |
| `writeLine(line)`           | Append a single line (for streaming/incremental) |
| `writeStream(stream, opts)` | Pipe a `ReadableStream<Uint8Array>`              |
| `getFilePath()`             | Get the file path for direct I/O                 |
| `finalize()`                | Finalize after using `writeLine`/`getFilePath`   |

### DataHandle

Lightweight reference to data already persisted:

| Field      | Description                               |
| ---------- | ----------------------------------------- |
| `name`     | Data artifact name                        |
| `specName` | The spec name from `resources` or `files` |
| `kind`     | `"resource"` or `"file"`                  |
| `dataId`   | Unique ID for this data                   |
| `version`  | Version number of this write              |
| `size`     | Size of the written content in bytes      |
| `tags`     | Tags from the writer options, plus the reserved tags the writer stamps (`specName`, `_swamp.kind`, and `_swamp.display` for a `display: false` spec) and the stamped `modelName`, which no user tag source can set |
| `metadata` | Full metadata for the data artifact       |
| `attributes` | Top-level resource attributes (resource kind only, optional) |

A run keeps at most 16 MiB of resource content, counted in stored bytes, as
parsed attributes (`ResourceAttributeBudget`). Once a run's resources pass that
cap, their handles carry no `attributes`. A workflow run applies one such budget
across all its steps to the handles it keeps for workflow-scope reports, and
keeps none when no selected report reads them (see
[workflows](workflows.md#run-memory)); separately, the result of a method
run, and of a workflow run or resume, lists the artifacts past its own 16 MiB
budget with `attributesOmitted: true` instead of their content. A run that
writes thousands of resources therefore keeps bounded memory and a `--json`
result that fits in one string. The content is still
written; read it with `swamp data get`.

### Write Atomicity (rollbackOnFailure)

By default, `writeResource()` and `createFileWriter()` commit each write
immediately: the `latest` marker advances and `data.latest()` consumers see the
data. If a method fails midway, earlier writes persist.

A method opts into all-or-nothing writes by setting `rollbackOnFailure: true`
on its definition:

```typescript
methods: {
  readAll: {
    description: "Read all 96 wells",
    rollbackOnFailure: true,
    arguments: z.object({}),
    execute: async (args, ctx) => {
      for (const well of wells) {
        await ctx.writeResource("reading", well, await instrument.read(well));
      }
      return {};
    },
  },
}
```

With `rollbackOnFailure` true, writes use deferred-latest mode:

1. **During execution**: data is written to disk but the `latest` marker does
   not advance. The catalog row is written with `is_latest=0`,
   `is_step_latest=0` and `is_pending=1` as soon as the version is allocated,
   before any content is written. Concurrent readers calling `data.latest()`
   see the previous version, or nothing.
2. **On success**: all `latest` markers advance and each catalog row is
   promoted through `upsertNewVersion`, which sets both flags by version
   order. Data becomes visible atomically.
3. **On failure**: version directories and catalog rows are removed, and both
   latest flags are recomputed for the remaining promoted rows. No trace of the
   failed writes remains.

Because markers never advance during execution, deferred-latest has no TOCTOU
window and nothing to roll back on failure.

The same holds when the method runs as a workflow step: the step's composite
repository sends each deferred write to the store that owns it by lifetime
(persistent, or the run's ephemeral store) and settles it there
([data.md](./data.md)).

**When NOT to use**: methods that interact with external systems and write data
reflecting real-world state should leave this flag unset. Their writes may be
the most accurate picture of reality even if the method fails partway. Methods
that write then throw on purpose (e.g. a code-review behavior that writes
results then throws on verdict=FAIL) must also leave it unset.

## Output

Each method invocation produces an output record in the datastore `outputs/`
directory (default `.swamp/outputs/`, not tracked in git). The record should
track the method's execution state as it runs and the list of artifacts it
produced. Its path should be
`outputs/{normalized-type}/{method}/{definition-id}-{timestamp}.yaml`.

### Output Lifetime

By default, outputs persist until removed manually with `swamp run gc`. That
command uses the repository's `.swamp.yaml` `garbageCollection.outputs`
retention (30 days when unset); `--older-than` overrides it for one run. A
method can declare an `outputLifetime` as a retention ceiling: a duration string
like `"1d"` or `"7d"`, or `"infinite"` for the default. The scoped
lifetimes `"ephemeral"`, `"job"` and `"workflow"` are not valid for outputs,
since outputs are not scoped to a process or workflow run.

`swamp run gc` uses `min(globalRetention, methodOutputLifetime)` as the cutoff
for each method's outputs. An operator can always tighten retention globally,
and the behavior author's declared ceiling is still respected.

High-traffic methods whose return value is consumed synchronously (e.g.
`swamp/server-token.redeem`) should declare a short lifetime (e.g. `"1d"`). This
keeps the outputs directory and the datastore index from growing without bound.

## Domain Events

The ModelRepository emits domain events when behavior data changes:

- `ModelCreated`: a new behavior definition is created via `behavior create`
- `ModelUpdated`: a behavior definition or data is modified
- `ModelDeleted`: a behavior is deleted

A `NoopRepoIndexService` is instantiated but not wired to the event bus. No
handler currently receives these events. See [repo.md](../surfaces/repo.md) for
details on domain events.
