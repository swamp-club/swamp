## End-to-End Workflow

1. **Create the report file** in `extensions/reports/` — export a `report`
   object with `name`, `description`, `scope`, optional `labels`, and `execute`.
2. **Register in manifest** — add the filename to the `reports:` list in
   `manifest.yaml`. Verify with `swamp behavior get <model> --json` to confirm
   the report appears in the resolved report set.
3. **Configure in definition YAML** — add the report name to `reports.require:`
   in the behavior or workflow definition if it should run beyond the
   behavior-type defaults. Use `reports.skip:` to exclude reports you don't
   need.
4. **Run and verify** — execute a method, then use
   `swamp report get <report-name> --behavior <model>` to confirm the report
   produces valid markdown and JSON output without errors.
5. **Check stored output** — run `swamp data query 'tags.type == "report"'` to
   verify the report artifact was persisted correctly.

## Creating Report Extensions

To create a new report extension, follow the
[extension guide](../extension/guide.md). It covers the TypeScript authoring
workflow, export contract, scopes, reading execution data, and testing.

## Report Control (Three Levels)

Reports are selected at three levels, most general to most specific:

1. **Behavior-type defaults** — `reports: [...]` on the behavior type
   (`ModelDefinition`).
2. **Definition YAML** — `reports.require` adds, `reports.skip` removes.
3. **Workflow YAML** — workflow-scope reports plus per-run overrides.

CLI flags apply last. `skip` always wins over `require`, and `require` makes a
report immune to CLI skip flags. See
[references/control-model.md](references/control-model.md) for the configuration
examples at each level, and [references/filtering.md](references/filtering.md)
for the full set composition and precedence rules.

## Publishing Reports

Reports can be published as part of extensions via the manifest `reports:`
field:

```yaml
# manifest.yaml
manifestVersion: 1
name: "@myorg/reports"
version: "2026.03.01.1"
license: MIT
description: "Cost and compliance reports"
reports:
  - cost_report.ts
  - compliance_report.ts
```

For the full publishing workflow, follow the
[extension-publish guide](../extension-publish/guide.md). It provides a
state-machine checklist that enforces all prerequisites before allowing a push.

## CLI Flags

### behavior run / workflow run

| Flag                          | Description                                   |
| ----------------------------- | --------------------------------------------- |
| `--skip-reports`              | Skip all reports (except definition-required) |
| `--skip-report <name>`        | Skip a specific report by name (repeatable)   |
| `--skip-report-label <label>` | Skip reports with this label (repeatable)     |
| `--report <name>`             | Only run this report (repeatable, inclusion)  |
| `--report-label <label>`      | Only run reports with this label (repeatable) |

### report search

Browse stored report results across all behaviors and workflows. Pass an
optional `[query]` argument for a case-insensitive substring match; the flags
below are exact matches.

| Flag                | Description                                                          |
| ------------------- | -------------------------------------------------------------------- |
| `[query]`           | Substring match on report name, data name, or variant                |
| `--behavior <name>` | Filter to a specific behavior (alias `--model`)                      |
| `--workflow <name>` | Filter to a specific workflow                                        |
| `--scope <scope>`   | Filter by report scope (`method`, `behavior` or `model`, `workflow`) |
| `--type <name>`     | Filter by exact report type name (e.g. `@myorg/cost`)                |
| `--label <label>`   | Filter by report label (repeatable)                                  |

### report get

| Flag                      | Description                                            |
| ------------------------- | ------------------------------------------------------ |
| `--behavior <name>`       | Scope to a specific behavior (alias `--model`)         |
| `--workflow <name>`       | Scope to a specific workflow                           |
| `--version <version>`     | Get specific version (default: latest)                 |
| `--variant <variant>`     | Select a specific forEach variant                      |
| `--markdown`              | Output as plain markdown instead of terminal-formatted |
| `--max-width <width>`     | Cap total output width in columns                      |
| `--max-col-width <width>` | Cap individual table column width in characters        |

## Report Data Storage

Report results are automatically persisted as data artifacts:

- **Markdown**: data name `report-{reportName}`, content type `text/markdown`
- **JSON**: data name `report-{reportName}-json`, content type
  `application/json`
- **Lifetime**: 30 days, garbage collection keeps 5 versions
- **Tags**: `type=report`, `reportName={name}`, `reportScope={scope}`, and on
  method-scope reports `methodName={method}` (the method that wrote that
  version)

Access stored reports via data query (see the [data guide](../data/guide.md)):

```bash
swamp data query 'tags.type == "report"'
swamp data query 'modelName == "my-model" && name == "report-cost-estimate"' --select content
```

## Output

Three output modes: **log** (default, terminal-formatted), **markdown**
(`--markdown`, raw pipe-tables for pasting), **JSON** (`--json`, structured
detail for agents).

**Width controls** (log and markdown modes): `--max-width N` caps total output
width. `--max-col-width N` truncates individual table columns with `…`. Both
combine. Env vars: `SWAMP_REPORT_MAX_WIDTH`, `SWAMP_REPORT_MAX_COL_WIDTH`.

## Related Guides

| Need                         | Guide                                          |
| ---------------------------- | ---------------------------------------------- |
| Work with behaviors          | [behavior](../behavior/guide.md)               |
| Create/run workflows         | [workflow](../workflow/guide.md)               |
| Create report extensions     | [extension](../extension/guide.md)             |
| Create custom behavior types | [extension](../extension/guide.md)             |
| Manage behavior data         | [data](../data/guide.md)                       |
| Repository structure         | [repo](../repo/guide.md)                       |
| Understand swamp internals   | [troubleshooting](../troubleshooting/guide.md) |

## References

- **Report API**: See [references/report-types.md](references/report-types.md)
  for full `ReportDefinition`, `ReportContext`, `ReportRegistry`, and
  `ReportSelection` type definitions
- **Control model**: See
  [references/control-model.md](references/control-model.md) for the
  configuration examples at each of the three control levels
- **Filtering**: See [references/filtering.md](references/filtering.md) for the
  full filtering semantics and precedence rules
- **Testing**: See [references/testing.md](references/testing.md) for unit
  testing report execute functions with `@swamp-club/swamp-testing`
