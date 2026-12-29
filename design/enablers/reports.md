---
audience: maintainer, extension-author
enables: [behaviors, workflows]
last-verified: 2026-10-28 @ e7f38146
---

# Reports

Reports are analysis functions that run after a method completes, or on demand.
They turn behavior and workflow execution context into markdown and JSON, saved
as data artifacts. Reports work on whatever context they get at runtime, not on
specific behavior types, so report logic stays separate from behavior code.

## Output availability in built-in summaries

Method, workflow and verification summaries describe each produced artifact in
`dataProduced`, including its effective `lifetime` and `availability`.
`availability: ephemeral` means the bytes live only in the current run. These
items have no `retrievalCommand`; Markdown explains that they are unavailable
after the run. Reports retain their metadata, never a copy of their contents.
Workflow and verification `retrievalCommands` arrays include only persistent
outputs. Mixed outputs and outputs written before a failure follow the same rule.

Persistent method pointers select the behavior's type and id, data name and
version, plus the workflow run id when recorded. Workflow pointers also select
the job and step. Commands keep their exact version after a later run writes the
same name. Normal retention or explicit deletion can still remove that version.
To retrieve an ephemeral spec's output later, override its lifetime with a durable
one such as `infinite` before running it.

## Report Definition

A report implements the `ReportDefinition` interface:

```typescript
interface ReportDefinition {
  description: string;
  scope: ReportScope;
  labels?: string[];
  execute(context: ReportContext): Promise<ReportResult>;
}

interface ReportResult {
  markdown: string;
  json: Record<string, unknown>;
}
```

- **description**: what the report produces, for humans.
- **scope**: `"method"`, `"model"` or `"workflow"`. Sets which context variant
  the report receives.
- **labels**: optional tags for filtering (e.g., `["cost",
  "finops"]`).
- **execute**: analyses the context and returns a result.

The full interface is in `src/domain/reports/report.ts`.

## Scopes

Each report declares a scope, which sets the shape of the context passed to
`execute`.

| Scope      | When it runs                             | Context variant          |
| ---------- | ---------------------------------------- | ------------------------ |
| `method`   | After a single method execution          | `MethodReportContext`    |
| `model`    | After a method execution (model-level)   | `ModelReportContext`     |
| `workflow`  | After a full workflow run completes      | `WorkflowReportContext`  |

Reports with `scope: "method"` or `scope: "model"` run against one behavior
instance and method call. Reports with `scope: "workflow"` run after all
workflow steps complete and get summary data for every step.

### Execution Path Parity

Method-scope and model-scope reports get the same context fields whether the
method ran directly via `swamp behavior run` or from a workflow step. Both
paths fill `swampSha`, `outputSpecs`, `executionStatus` and every other
`MethodReportContext` field. In both paths, reports also run on failed
executions, with `executionStatus: "failed"` and `errorMessage` set, and
`dataHandles` holding any data the method persisted before it failed.

In a workflow, a failed step's report artifacts are recorded on its step run
exactly as a successful step's are, so run history and
`swamp data list --workflow --run` reach them. A failed forEach iteration uses
the same vary-suffixed report names as a successful one. The built-in workflow
summary lists the data a failed method step wrote. Its retrieval hints,
like those of the built-in verification and method summaries, are
`swamp data query` commands that name the run, job and step (or, for a method
run, the behavior and version), so they read exactly the item listed
(`src/domain/data/data_query_command.ts`).

## Report Context

The three context variants share base fields and differ by scope
(`src/domain/reports/report_context.ts`).

### Base Fields (all scopes)

| Field                  | Type                    | Description                                        |
| ---------------------- | ----------------------- | -------------------------------------------------- |
| `repoDir`              | `string`                | Repository root path                               |
| `logger`               | `Logger`                | LogTape logger for report output                   |
| `dataRepository`       | `UnifiedDataRepository` | Read/query persisted data                          |
| `definitionRepository` | `DefinitionRepository`  | Read behavior definitions; takes a type string too |
| `swampSha?`            | `string`                | Git commit sha of the swamp repo at execution time |

### MethodReportContext / ModelReportContext

Method and model scope contexts have the same core fields. Only method-scope
contexts also have `extensionFile`.

| Field             | Type                          | Description                                           |
| ----------------- | ----------------------------- | ----------------------------------------------------- |
| `scope`           | `"method"` / `"model"`        | Discriminant                                          |
| `modelType`       | `ModelType`                   | The behavior type                                     |
| `modelId`         | `string`                      | Behavior instance ID                                  |
| `definition`      | `{ id, name, version, tags }` | Definition metadata                                   |
| `globalArgs`      | `Record<string, unknown>`     | Evaluated global arguments                            |
| `methodArgs`      | `Record<string, unknown>`     | Per-method arguments                                  |
| `methodName`      | `string`                      | Which method was invoked                              |
| `executionStatus` | `"succeeded"` / `"failed"`    | Method outcome                                        |
| `errorMessage?`   | `string`                      | Error message when execution failed                   |
| `dataHandles`     | `DataHandle[]`                | Data artifacts produced by the method                 |
| `outputSpecs?`    | `OutputSpecInfo[]`            | Output spec schemas from the behavior type definition |
| `provenance?`     | `ExecutionProvenance`         | The run's recorded provenance (see below)             |
| `extensionFile`   | `(relPath: string) => string` | Resolve extension asset path (method-scope only)      |

### WorkflowReportContext

| Field              | Type                             | Description                                   |
| ------------------ | -------------------------------- | --------------------------------------------- |
| `scope`            | `"workflow"`                     | Discriminant                                  |
| `workflowId`       | `string`                         | Workflow UUID                                 |
| `workflowRunId`    | `string`                         | Run UUID                                      |
| `workflowName`     | `string`                         | Workflow name                                 |
| `workflowStatus`   | `"succeeded"` / `"failed"`      | Overall run outcome                           |
| `inputs?`          | `Record<string, unknown>`        | Workflow inputs captured for the run          |
| `stepExecutions`   | `StepExecution[]`                | Per-step details (job, task, status)          |

Each `stepExecutions` entry has `jobName`, `stepName`, `taskType`, `modelName`,
`modelType`, `methodName`, `status` (`"succeeded"`, `"failed"` or `"skipped"`),
`dataHandles`, `methodArgs`, `modelId`, `globalArgs` and an optional
`errorMessage`. `taskType` is the step's task kind (`model_method`, `assert`,
`manual_approval`, `workflow`). For non-behavior tasks, the behavior fields
(`modelName`, `modelType`, `methodName`, `modelId`) are empty strings, and
`errorMessage` holds the failure reason if the step failed.

## Standalone Report Extensions

Reports are TypeScript files in `extensions/reports/`. Each file exports a
`report` object:

```typescript
export const report = {
  name: "@myorg/cost-summary",
  description: "Summarize estimated costs from resource attributes",
  scope: "method" as const,
  labels: ["cost", "finops"],
  execute: async (context) => {
    // Analyze context.dataHandles, context.globalArgs, etc.
    return {
      markdown: "## Cost Summary\n...",
      json: { totalEstimatedCost: 42.50 },
    };
  },
};
```

### Name Convention

Report names use the `@collective/name` pattern, with optional nested path
segments (e.g., `@myorg/cost-report` or `@myorg/aws/cost-report`), as behaviors
and other extension types do. When distributed via `extension push`, the
collective must match the extension's collective.

### Loader Validation

The shared extension loader (`src/domain/extensions/extension_loader.ts`) is
configured with `reportKindAdapter`
(`src/domain/extensions/report_kind_adapter.ts`). It finds `.ts` files
recursively in the reports directory (except `_test.ts`) and bundles each with
Deno (zod externalized). It then validates the `report` export against the
adapter's Zod schema (`UserReportSchema`), which requires:

- `name`: matches `@collective/name[/subname/...]` or
  `collective/name[/subname/...]`, with lowercase `[a-z0-9_-]` segments only
  (`USER_REPORT_NAME_PATTERN`)
- `description`: non-empty string
- `scope`: one of `"method"`, `"model"`, `"workflow"`
- `labels`: optional `string[]`
- `execute`: function

Files without a `report` export are silently skipped; they may be utility
modules. Bundles are cached in `.swamp/report-bundles/` and invalidated by
content fingerprint (sha-256 over the entry point plus every local `.ts` dep).
mtime checks were unreliable with atomic-rename saves, mtime-preserving sync
tools and sub-millisecond edits (issue #125).

## Report Registry

`ReportRegistry` is a `Map`-backed registry of report definitions keyed by
name. Each report type is in one of two states:

- **Fully loaded**: the bundle is imported and the `ReportDefinition` (with its
  `execute` function) is in the internal `reports` map. `register`, `get`,
  `getAll`, `getByScope` and `has` all work on fully loaded entries.
- **Lazy**: the extension bundle catalog lists the type, but its bundle is not
  imported yet. Lazy entries live in a separate `lazyTypes` map, built from the
  on-disk catalog on the second and later process starts without reading the
  bundles. `registerLazy`, `isLazy`, `getAllLazy` and the `LazyReportEntry`
  type cover this state.

`ensureTypeLoaded(name)` imports one lazy entry's bundle on demand and calls
`promoteFromLazy` to make it fully loaded. Concurrent callers for the same type
share one in-flight promise through an internal `typeLoadPromises` map, so a
burst of promotions imports each bundle at most once. `ensureTypeLoaded` does
nothing for types that are already loaded or not registered.

The CLI sets two hooks on the registry at startup (`src/cli/mod.ts`):

- `setLoader`: a full eager-load fallback that walks the reports directory and
  imports every bundle. `ensureLoaded()` triggers it; it is the path used when
  no catalog is available.
- `setTypeLoader`: a per-type loader that imports one bundle via that type's
  catalog entry. It backs `ensureTypeLoaded` in normal operation.

**Promotion contract for iteration.** `getAll()` returns only fully loaded
entries. Any domain service that iterates the registry (chiefly
`executeReports` in `report_execution_service.ts`) must first call
`ensureTypeLoaded` for every candidate name, then call `getAll()` and filter.
Candidates are usually `selection.require` plus the behavior type's declared
report defaults. Skip this and lazy user-extension reports silently vanish on
the second and later process runs, when the populated catalog leaves only
eagerly registered builtins in the fully loaded map. Issue #81 fixed this
regression after the lazy-loading rework in #1089.

The global singleton uses `globalThis` so every module shares the same
registry. This matters when extensions are loaded outside the bundle:

```typescript
const REPORT_REGISTRY_KEY = "__swampReportRegistry";
export const reportRegistry: ReportRegistry =
  (globalThis as any)[REPORT_REGISTRY_KEY] ??= new ReportRegistry();
```

Registering a duplicate name throws. The full API is in
`src/domain/reports/report_registry.ts`.

## Three-Level Control Model

Three layers select reports, from broadest to most specific.

### 1. Behavior-Type Defaults

A behavior type declares default reports in `ModelDefinition.reports: string[]`.
These are report names, not values, so the behavior and report bounded contexts
stay separate:

```typescript
export const model = {
  type: "@myorg/ec2-instance",
  reports: ["@myorg/cost-summary", "@myorg/compliance-check"],
  // ...
};
```

Every registered report named in this list is a candidate whenever a method
runs on this behavior type.

### 2. Definition YAML Overrides

Each definition can adjust which reports run with a `reports` field:

```yaml
reports:
  require:
    - "@myorg/cost-summary"
    - name: "@myorg/security-audit"
      methods: ["create", "update"]
  skip:
    - "@myorg/compliance-check"
```

- **`require`**: these reports join the candidate set and ignore CLI skip
  flags. An entry is a plain string (all methods) or an object with `name` and
  an optional `methods` array to limit it to those methods.
- **`skip`**: these reports never run. If a report is in both lists, skip wins.

### 3. Workflow YAML Overrides

Workflows also accept a workflow-level `reports` field with the same
`require`/`skip` structure. It applies to workflow-scope reports.

```yaml
reports:
  require:
    - "@myorg/workflow-summary"
  skip:
    - "@myorg/verbose-audit"
```

## Report Selection

The `ReportSelection` type and `ReportRef` union define the YAML selection
schema (`src/domain/reports/report_selection.ts`).

```typescript
type ReportRef = string | { name: string; methods?: string[] };

type ReportSelection = {
  require?: ReportRef[];
  skip?: string[];
};
```

`ReportSelectionSchema` (Zod) validates report selection in both definition and
workflow YAML files.

## Filtering Semantics

`filterReports` in `report_execution_service.ts` runs these steps:

1. **Build candidate set**: the union of behavior-type defaults
   (`ModelDefinition.reports`) and `selection.require` names. Workflow scope has
   no behavior-type defaults, so its candidates are `selection.require` only.
2. **Scope filter**: only reports for the requested scope pass.
3. **Definition/workflow skip**: `selection.skip` names are removed. Skip
   always wins.
4. **Method scoping**: required refs with a `methods` array are dropped when
   the current method is not listed.
5. **Required immunity**: reports in `selection.require` survive every CLI
   skip flag.
6. **CLI skip flags**: `--skip-reports` removes all non-required reports.
   `--skip-report <name>` and `--skip-report-label <label>` remove matching
   non-required reports.
7. **Inclusion filters**: `--report <name>` and `--report-label <label>` keep
   only matching reports.

### Unresolvable Required Reports

A `selection.require` name that matches nothing, neither loaded nor
lazy-indexed after promotion, is a contract violation and is not silently
ignored (swamp-club#640). `executeReports` then logs a warning naming the
report and emits a `report_failed` event. It saves a fallback error artifact,
so `swamp report search` shows the failure, and counts it in
`ReportExecutionSummary.failures`. That makes `swamp behavior run` fail,
as a required report that loads and then throws would. Names also listed
in `selection.skip` are exempt, because skip wins and the report was never
going to run.

Runners that call `executeReports` more than once with the same selection
(method and model scope passes) avoid a duplicate failure with the
`emitUnresolvableRequireFailures` parameter, passing `true` on exactly one
call.

### Filter Options Are Optional

`ReportFilterOptions` carries CLI flags. Callers of the workflow execution
service with no CLI flags to pass (workflow resume, embedded runs) leave it out.
No filter means no filtering: the service defaults it to `{}`, so reports,
including required ones, always run. Report execution must never depend on the
presentation layer providing an options object.

Key invariants:

- **Skip always wins over require.** A report in both `skip` and `require` is
  skipped.
- **Required reports are immune to CLI skip flags.** `--skip-reports` and
  `--skip-report <name>` cannot stop a required report.
- **Only candidates run.** A report must be in behavior-type defaults or in
  `require`. Being registered is not enough.

## Data Persistence

`persistReportData` saves report results as data artifacts. Each report
produces two:

| Artifact   | Data name                     | Content type         |
| ---------- | ----------------------------- | -------------------- |
| Markdown   | `report-{reportName}`         | `text/markdown`      |
| JSON       | `report-{reportName}-json`    | `application/json`   |

`{reportName}` is the report name after `sanitizeReportNameForData`, which
replaces path-unsafe characters such as `/`. forEach iterations add the vary
suffix: `report-{reportName}-{suffix}` and `report-{reportName}-{suffix}-json`.
The suffix comes from the iteration item the way a `vary` suffix does
([data.md](../primitives/data.md)): an object without `key`, `name` or `id`
gives a 16-hex hash, never its JSON.

Both artifacts are written with:

- **Lifetime**: `30d`
- **Garbage collection**: `5` (keep latest 5 versions)
- **Tags**: `{ type: "report", reportName, reportScope }`, plus `methodName`
  on method-scope reports: every method of a behavior writes the same data
  name, so each version records which method wrote it

**Empty results are not persisted.** If `execute()` returns empty markdown
(after trimming), nothing is saved and the previous version stays `latest`. This
stops method-scoped reports that return nothing for methods they do not apply to
from hiding real content behind 0-byte versions. Completion is still announced
(`onReportCompleted` with no data handles), so JSON output and event consumers
see the report ran. The log-mode `behavior run` and `workflow run` output
hides an empty report entirely, and frames it with an empty body under `-v`.

Data handles are returned in the `ReportExecutionResult` and included in the
final view.

## Error Handling

A throw from a report's `execute()` **flips the run status to "failed"** and
changes the exit code. The final `ModelMethodRunView.status` is `"failed"` when
`reportFailures > 0`.

When `execute()` throws, swamp builds a fallback error artifact with the
built-in `buildReportErrorResult` function
(`src/domain/reports/builtin/report_error_report.ts`). It is saved under the
same data name the report would have used, so
`swamp data query 'modelName == "<model>" && name == "report-{reportName}-json"' --select content` still
returns useful diagnostics.

The fallback JSON artifact contains:

```json
{
  "error": true,
  "reportName": "@example/failing-report",
  "scope": "workflow",
  "message": "the error message from the throw"
}
```

Consumers can check the `error` field to tell a fallback error artifact from a
real result.

A required report that cannot be resolved at all gets the same fallback
artifact (see "Unresolvable Required Reports" above). Its `message` field holds
the "Required report not found" diagnostic instead of a throw from `execute()`.

If saving the fallback artifact fails, that error is silently dropped so it
does not hide the original report error. Only the `WRN` log line then carries
the error.

## Run Provenance

Method and model scope contexts carry `provenance`, the record the run saved
about where it came from. It is the same value `swamp behavior history get`
shows: `definitionHash`, `modelVersion`, `triggeredBy`, and when known
`initiatedBy`, `workflowId`, `workflowRunId`, `stepName`, `parentOutputId`,
`callerExtension` and `bundleFingerprint`. A direct run records `triggeredBy: "manual"`; a workflow
step records `"workflow"` with its workflow, run and step, and the principal
that started the workflow run as `initiatedBy`.

The builtin `@swamp/method-summary` report copies it into a `provenance` object
in its JSON and a Provenance section in its markdown. Comparing
`definitionHash` and `modelVersion` between the last successful run and the
first failed one tells a definition change or extension upgrade apart from a
bad input (swamp-club#3722).

`definitionHash` is taken over the stored definition as authored, before any
`--input` value or workflow step input is written into its arguments and before
expressions and vault references are resolved. Per-call inputs therefore never
change it and no resolved value reaches it. A direct-execution (`@type`)
definition is assembled from the call's arguments, so in a workflow it is
hashed in its persisted form, where sensitive values are vault references. Run
records written before this rule hashed the definition after inputs were
applied, so their hashes are not comparable with newer ones.

## Sensitive Argument Redaction

The builtin `@swamp/method-summary` report records argument names only and
never saves argument values. Its markdown and JSON artifacts list argument keys
(`string[]`), not key-value objects. This removes the risk of leaking secrets
passed as literal `--input` values or resolved from expressions
(swamp-club#1746).

Report contexts also include an optional `redactSensitiveArgs` helper for
custom extension reports that show argument values. It replaces values marked
`{ sensitive: true }` in the behavior type's Zod schema with `"***"`.
`buildRedactSensitiveArgs` builds it and attaches it to the context before the
report runs (`src/domain/reports/report_execution_service.ts`).

```typescript
redactSensitiveArgs?(
  args: Record<string, unknown>,
  argsKind: "global" | "method",
): Record<string, unknown>;
```

The helper calls the shared `redactSensitiveValues(schema, data)` primitive
(`src/domain/models/sensitive_field_extractor.ts`). That walks the behavior
type's Zod schema via `extractSensitiveFields`, deep-clones the args, and
replaces matching values with `"***"`.

- **Method/model scope**: looks up the schema via `modelRegistry.get(modelType)`
  and returns a redacted clone.
- **Workflow scope**: returns args unchanged, since there is no single behavior
  type to look up.
- **No behavior definition found**: returns every value as `"***"` via
  `redactAllValues`. This is the safe default when there is no schema for
  field-level redaction.
- **No argument schema found**: returns every value as `"***"` via
  `redactAllValues`.

Custom extension reports that output argument values should call
`context.redactSensitiveArgs(args, kind)` so they do not save secrets.

`redactSensitiveValues` is the one redaction primitive for every surface that
honors the `sensitive: true` flag. `swamp behavior get` applies it to a
behavior's global arguments in the libswamp read path before building
`ModelGetData` (`src/libswamp/models/get.ts`). The log and JSON renderers, and
`swamp behavior search` (same read path), therefore show `"***"`. With no
behavior type, the schema is unknown and `redactAllValues` redacts everything,
as in the report path.

Report contexts also get pre-vault arguments. Args are captured before
`resolveRuntimeExpressionsInDefinition` replaces vault expressions with
sentinel tokens. Reports therefore show vault expression strings like
`${{ vault.get('default', 'password') }}`, never the resolved secrets.

## CLI

### `swamp report list` / `swamp report type search`

These list registered report definitions: the report types currently loaded
from extensions and builtins. `swamp report search` is different; it lists
stored report results (artifacts from past runs).

`swamp report list` is an alias for `swamp report type search`. Both open an
interactive TUI picker with each report's name, scope and description. Pass
`--json` for structured output.

```bash
swamp report list
swamp report list cost
swamp report type search
swamp report type search --json
```

### `swamp report get`

Reads a stored report's content. Reports are saved automatically after method
execution.

```bash
swamp report get cost-summary --behavior my-model
swamp report get cost-summary --behavior my-model --markdown
swamp report get cost-summary --behavior my-model --json
swamp report get cost-summary --workflow deploy-pipeline
```

| Flag                      | Description                                                     |
| ------------------------- | --------------------------------------------------------------- |
| `--behavior <name>`       | Scope to a specific behavior; `--model` is its alias            |
| `--workflow <name>`       | Scope to a specific workflow                                    |
| `--version <version>`     | Get specific version number (default: latest)                   |
| `--variant <variant>`     | Select a specific forEach variant                               |
| `--markdown`              | Plain markdown, not terminal-formatted; conflicts with `--json` |
| `--json`                  | Output in JSON format                                           |
| `--max-width <width>`     | Cap total output width in columns                               |
| `--max-col-width <width>` | Cap individual table column width in characters                 |

### `swamp report search`

Lists stored report results. `--behavior <name>` (alias `--model`) and
`--workflow <name>` filter by owner, `--type <name>` by report type,
`--label <label>` by label, and `--scope <scope>` by the scope a report
declares: `method`, `model` or `workflow`. `--scope behavior` is the behavior
spelling of `model` (swamp-club#3410): the CLI sends and filters on `model`,
locally and over `--server`, and every other value as typed. `behaviour` is
not a synonym. A report definition's `scope` stays `"model"`.

`report search` and `report get`, locally and on serve, choose their
candidates from the data catalog (`_catalog.db`) by tag: rows in the
repository's own namespace whose `type` tag is `report`, whose content type is
`text/markdown`, latest and published, of one owner when `--behavior` or
`--workflow` names it. Only those items' metadata is read, through the search
share (12 of 16) of the scan permits, of which long output scans may hold
only 6 (`src/infrastructure/persistence/scan_permits.ts`), so a method run's
lookups keep their own (`src/infrastructure/persistence/catalog_report_adapter.ts`,
swamp-club#4075). The cost grows with stored reports, not with all data. A
missing catalog is rebuilt first, and one being rebuilt is waited for. A rename
marker is skipped and each data name is listed once, as a walk of the data
directory would. A report whose catalogued version is missing, empty or
unreadable on disk is left out with a warning that names it and its owner,
rather than failing the search; when the catalog may be out of date, the
warning suggests `swamp doctor datastores` to check it, which works for both
datastore engines. Non-report data is never read, so an
unreadable item no longer hides the reports stored beside it. On serve, a cancelled
request starts no further read and replies `cancelled`.

### Report Flags on `behavior run`

| Flag                              | Description                                      |
| --------------------------------- | ------------------------------------------------ |
| `--skip-reports`                  | Skip all post-run reports                        |
| `--skip-report <name>`           | Skip a specific report by name (repeatable)      |
| `--skip-report-label <label>`    | Skip reports matching a label (repeatable)       |
| `--report <name>`                | Only run this report (inclusion, repeatable)     |
| `--report-label <label>`         | Only run reports with this label (inclusion)     |

### Report Flags on `workflow run`

The same five flags as on `behavior run`, with the same meanings:
`--skip-reports`, `--skip-report <name>`, `--skip-report-label <label>`,
`--report <name>`, `--report-label <label>`.

## Output

Reports support the CLI's two output modes:

- **Log mode**: renders each report's markdown to the terminal under a
  separator header with the report name, using `renderMarkdownToTerminal`.
- **JSON mode**: emits one JSON object, the full `ModelReportView`, with all
  report results (name, scope, success, markdown, json, error).

See `src/presentation/renderers/model_method_run.ts`.

## Reports Directory Resolution

The reports directory is resolved in the same order as other extension
directories:

1. `SWAMP_REPORTS_DIR` environment variable
2. `reportsDir` in `.swamp.yaml`
3. Default: `extensions/reports/`

Reports placed next to behaviors in `paths.base: manifest` extensions are also
found. If a manifest such as `extensions/models/myext/manifest.yaml` declares
`reports:` entries with `paths.base: manifest`, its directory is added as a
report source directory at startup (`discoverManifestCrossKindDirs` in
`src/cli/mod.ts`).

See `src/cli/resolve_reports_dir.ts`.
