---
audience: maintainer
enables: [workflows, behaviors, serve]
last-verified: 2026-12-07 @ 803c3ec9a
---

# Cross-workspace workflow search

**Status:** Phases 1 and 2 have shipped: the query language and the
current-repo matcher (swamp-club#5492), `workflow search --all-workspaces`
(swamp-club#5482), and the index it now reads through, `IndexedWorkflowSource`
(swamp-club#5483). `uses:<type>` also reaches types through the definitions a
step names (swamp-club#5542). Index narrowing is built but not on the CLI path;
see [The index](#the-index). The start page has not started. It follows
[cross-workspace behavior search](./cross-workspace-behavior-search.md), which
left workflows out and named its port per primitive so this could follow.
Phases 1 to 3 are swamp-club#5482, swamp-club#5483 and swamp-club#5484.

`swamp workflow search` takes the query language below (`matchWorkflow` behind
`filterWorkflowSearchItems` in `src/libswamp/workflows/search.ts`), in the repo
it runs in or, with `--all-workspaces` or `--workspace`, across registered
workspaces. This doc covers both, on the CLI and on the start page, with the
trust, limits and index the behavior search already has.

## What the user sees

```
swamp workflow search deploy --all-workspaces
swamp workflow search uses:@swamp/aws/s3 --workspace misty-heron
```

The picker, plain list, JSON and footer work as
`behavior search --all-workspaces` does: results grouped by workspace, picker
rows that lead with the name and mark an untrusted workspace with `!`, an
`(untrusted)` marker in the preview, plain list and log output, skipped
workspaces with their reasons, and the count of files a scan could not read. A
plain-list row shows job and step counts where a behavior row shows its type,
and the plain list ends with the same "Not searched" lines as the picker.
Without either flag, `workflow search` searches the current repo as today,
through the new matcher. With either flag, CLI startup leaves the current repo
alone: it sets up no extension loaders and reconciles no extension catalog for
it.

In the picker, current repo and across workspaces, the rows `matchWorkflow`
accepts are the matches and the header counts them alone. The similar rows
below the divider are fuzzy matches over the name only. A description, the
workspace name or the UUID id would let almost any short query match as a
subsequence; the word pass already matches a description or id by substring.

On the start page, the **Search behaviors** tab becomes **Search**, with an
All / Behaviors / Workflows choice beside the workspace picker. Results stay
grouped by workspace; inside a group, behaviors and workflows are separate
lists. A workflow row shows its name, description, tags, "3 jobs, 7 steps" and
what it uses. Open, the stale-workspace guard and text-only rendering are
unchanged (see [swamp start](../surfaces/start.md#search-behaviors)).

## Domain

- **`WorkflowQuery`** is a value object: free-text terms and the `tag:k=v`,
  `tag:k`, `workspace:` and `uses:` filters. It shares `BehaviorQuery`'s
  tokenizer (quotes, escapes, a half-typed quote, empty values read as free
  text), so the two languages can never drift apart on how a query splits.
  Each query declares which filter names it knows; `type:` is free text in a
  workflow query, since a workflow has no type.
- **`WorkflowSummary`** is a value object: the workspace name and real folder,
  and the workflow's id, name, description, tags, job count, step count and
  its static references (below). It never holds inputs, global arguments,
  expressions or step bodies.
- **`matchWorkflow(query, summary)`** is a pure function. A summary matches
  when every free-text term is a case-insensitive substring of its id, name,
  description or a tag value, and every filter holds.

`matchWorkflow` replaces `filterWorkflowSearchItems` everywhere it is called:
`workflow search` itself, serve's current-repo workflow search
(`src/serve/handlers/workflow_handlers.ts`), and the interactive picker
(`src/presentation/renderers/workflow_search.tsx`), which parses the typed text
as a `WorkflowQuery` on each keystroke, as the behavior picker does with
`parseBehaviorQuery`. Today the whole query is one lowercase substring, so the
move changes what a current-repo search returns, for the CLI and serve alike:

- `deploy prod` is two terms that must both match, not the literal text;
- quotes and escapes are parsed;
- `tag:`, `workspace:` and `uses:` tokens are filters, not text;
- a term also matches tag values, so `WorkflowSearchItem` gains `tags`.

Serve's access checks are untouched: the matcher only narrows what they
already let through.

Trust stays with `WorkspaceRegistry` and is joined at search time, as for
behaviors.

### What a workflow uses

A summary records each step's static reference, one level deep, read with
`workflowStepTargets` (`src/domain/workflows/step_targets.ts`), so the list of
reference fields lives in one place:

- **definitions**: a `model` target's `modelIdOrName` (a `behavior` field is
  already normalized to it);
- **types**: a `direct` target's `modelType`;
- **workflows**: a `workflow` target's `workflowIdOrName`.

A reference for which `containsExpression` holds cannot be resolved without
running the workflow. It is not recorded; the summary sets
`dynamicReferences: true` instead, and the results mark the workflow "uses
references decided at run time".

`uses:x` holds when x equals a recorded definition or workflow name
(case-insensitive), or names a recorded type or a type above it, with
`type:`'s normalization and prefix rule from the behavior query, or names a
type reached through a recorded definition (below). Nested workflows are not
expanded. `uses:` therefore answers "which workflows call this, one level
deep".

#### Types reached through a definition

Most steps call a definition by name, so the recorded types alone leave
`uses:<type>` nearly always empty. At search time, `typesThroughDefinitions`
(`src/domain/workflows/definition_types.ts`) maps each recorded definition to
its type through a `DefinitionTypeLookup` built from the same workspace's
definitions. `matchWorkflow` reads them from the item's optional
`typesFromDefinitions`, and results carry that list, without the types the
steps already name, so a caller sees where each type came from.

- **Never stored.** A workflow row depends on its own file alone; a type
  through a definition depends on the definition's file, so it is resolved at
  search time and kept out of `WorkflowSummary` and its stored form.
- **Only for `uses:`.** The current repo and serve resolve only when
  `queryNeedsDefinitionTypes` finds a `uses:` filter; the picker always
  resolves, since it re-filters as the query is edited.
- **Only what steps reference, over serve.** `findDefinitions` is handed the
  definition names and ids the workflows' steps record. Serve resolves those
  through its definition index, which answers an unchanged file from what it
  kept, and authorizes only them; the lookup reads nothing else, so the answer
  is the one every definition would give. The local CLI reads every
  definition. A definition rewritten in place to declare another name is found
  once its directory changes, as serve's other name lookups find it.
- **As a run resolves.** An exact, case-sensitive name first, a primary
  definition shadowing an auto-definition of the same name; then an id, only
  when the reference is a UUID. A name several primary definitions share gives
  all their types, where a run calls the first it reads: a deliberate superset.
- **Current repo:** `findAllIncludingAutoGlobal`, which marks auto-definitions.
- **Serve and MCP:** only definitions the caller may read
  (`canonical.model`), narrowed before matching, since a match would otherwise
  reveal an unreadable definition's type.
- **Across workspaces:** each workspace's definitions through
  `IndexedBehaviorSource`, read beside its workflows; see
  [Application service](#application-service).

## Reading another workspace

A port, `WorkspaceWorkflowSource`, gives `summaries(workspace, signal?)`: the
workspace's workflow summaries with a broken-file count, a skip with a reason,
or `stopped`. Its contract is `WorkspaceBehaviorSource`'s, with the same skip
reasons, including `managed_config` until a managed workspace's config folder
is searched.

`scanWorkspace` walks `workflows/` beside `models/` in one pass when asked to:
its options take `workflowReaderFor` to add workflows and `behaviors: false` to
leave `models/` unread, and it returns a result for each kind asked for. A
behavior-only scan, the behavior index's included, walks and counts exactly as
before. `workflows/` is listed the way `YamlWorkflowRepository` lists it:
top-level regular files named `workflow-*.yaml`, sorted; links and folders are
passed over, so a search never reports a workflow swamp itself would not load.
Each listed file is read with the definition scan's rules: opened without
following a link and size-checked from the open descriptor. Aliases are
bounded rather than refused, because workflows reuse blocks such as
`globalArgs` with them: Zod walks an aliased node once per alias, so a file
whose aliases add more than `MAX_WORKFLOW_ALIAS_NODES` (10,000) nodes, or that
holds a cyclic or dangling alias, is counted broken. Definition files still
refuse every alias. Both ports read that one walk, and a search that asks for
both kinds walks each workspace once. The file, entry and byte limits count
both kinds together, and a crossed limit, a skip or a stop answers for both.

The limits were re-measured with workflows on the setup the behavior search's
Limits section describes, and the defaults stand:

| Workspace                                         | Time   | Peak RSS |
| ------------------------------------------------- | ------ | -------- |
| 200 realistic workflows, 0.8 MiB                  | 0.3 s  | 150 MiB  |
| 10,000 small workflows                            | 2.2 s  | 216 MiB  |
| One 1 MiB workflow in the costliest shape         | 1.1 s  | 118 MiB  |
| 8 MiB of workflows in the costliest shape         | 8.6 s  | 1.2 GiB  |

The costliest shape is a flow-style step list with nested inputs on every
step. It parses at about 1.1 s per MiB, as the costliest definitions do, so the
shared byte limit bounds a combined walk as it bounds a behavior scan.

Each workflow file is parsed by a new `parseWorkflowText`, in its own module for
the reason `parseDefinitionText` is: the import closure of
`yaml_workflow_repository.ts` reaches the extension loader, which a scan must
never load. It builds a domain `Workflow` from `WorkflowSchema`
(`src/domain/workflows/workflow.ts`), so `workflowStepTargets` applies to it
unchanged. The architecture rule holds the static import closure of the parse
and scan modules, type imports included, clear of the extension loader, the
datastore resolver and the workflow repository; a barrel import in that closure
is the usual way it breaks. `YamlWorkflowRepository` calls the same parser, so a file reads the
same in both places.

### The extension-workflows folder

After `workflows/`, the workflow walk lists the folder the marker's
`workflowsDir` names, or `extensions/workflows` when it names none: the folder
`ExtensionWorkflowRepository` reads locally, and where a repo such as swamp's
own (`workflowsDir: verification`) keeps hand-written workflows. Its files are
plain YAML, so reading them loads no extension. `SWAMP_WORKFLOWS_DIR` is not
applied: it configures the searching process, not another workspace.

- **Containment.** The marker is input from another repo. The folder is
  resolved to its real path, which must lie within the workspace's real
  folder, and the walk lists that checked path, never the unresolved name.
  Each file is then read with the boundary check above, so a link inside it
  is read only when it stays in the workspace. A folder outside, through `..`,
  an absolute path or a link, is never walked.
- **Listing.** As `ExtensionWorkflowRepository` does: nested folders in name
  order, `.yaml` and `.yml`, manifest file names skipped, and a document
  without a top-level `jobs` key read as empty, not broken.
- **Precedence.** As `CompositeWorkflowRepository` does: a workflow in
  `workflows/` wins a name over one in this folder, and within it the first in
  walk order wins. Precedence is applied in the scan, before the query, so a
  shadowed copy never matches. When the folder is `workflows/` or lies above
  it (such as `.`), the walk reads `workflows/` like the local repository
  does, nested and non-`workflow-*` files included, and skips only the files
  the `workflows/` listing already read.
- **Limits.** The folder shares the file, entry, depth and byte limits with
  `workflows/`, but a limit it crosses drops only its own summaries: the
  workspace stays `scanned` with the `workflows/` results, and the folder is
  reported `too_large`; a folder that cannot be listed is reported
  `unreadable` the same way. A workspace that searched cleanly before keeps its
  results however large or unreadable its extension folder is.

### What a scan leaves unsearched

A `scanned` workspace carries `unsearched` when a folder that may hold its
workflows was not read, so a partial search never reads as a clean count:

- `workflows_dir` with `outside_workspace`, `unreadable` (including a
  `workflowsDir` that is not a string, shown as `(not a string)` and never
  converted) or `too_large` and its limit;
- `extension_sources`, when `.swamp-sources.yaml` exists, since its folders
  are resolved only by loading the sources;
- `pulled_extensions`, when a pulled extension holds a `workflows` folder with
  an entry in it. Pull scaffolds an empty `workflows` folder for every
  extension, so an empty one does not count. Names nest (`@scope/name/sub`), so
  the whole `.swamp/pulled-extensions` tree is walked within the entry and depth
  limits.

The last two check names only: the sources file and the lockfile are never
read, and a link, an error or a crossed limit counts as present. JSON output carries `unsearched` on the `scanned`
entry, absent when empty; log mode lists each partly searched workspace under
"Not searched:".

## The index

`BehaviorIndex` holds workflow rows in the same SQLite file, in three tables
of their own:

- `workflow_rows`, keyed by workspace folder and the workflow file's path
  relative to it, holding the summary, the file's fingerprint, and whether the
  file was read as an extension workflow, which needs a top-level `jobs` key;
- `workflow_references`, one row per recorded reference: a `name` key for a
  definition or workflow name, lowercased, and a `type` key for a normalized
  type;
- `workflow_text`, a contentless FTS5 trigram table over id, name, description
  and tag values, built only when the behavior text table is, under the one
  text-match mode the file records.

`IndexedWorkflowSource` reads through them as `IndexedBehaviorSource` does
through the behavior rows, with the same rules: a row answers for a listed file
only while a stat of the file matches it and the file is listed under the same
`jobs` rule; a link, a stat too recent to trust,
and a broken or empty file are never stored; a stopped scan changes no rows; a
skipped or missing workspace loses its rows; a write blocked by another process
is dropped, and holds writes for the rest of the search. The two sources share
that handling, and the row check, through `indexed_source_support.ts`. Each
source writes and forgets only its own kind's rows, so workflow rows of a
workspace that is no longer registered stay until a workflow search runs. They
are never returned, since a search reads only registered folders.

`workflowCandidatesFor` narrows the rows as `candidatesFor` does for
behaviors, and `matchWorkflow` has the final say over every candidate. Free
text goes to FTS5 under the behavior rules. Each `uses:` value becomes a lookup
on `workflow_references`: a `name` key equal to the value, lowercased, or a
`type` key equal to the value's normalized type or in the range from that type
plus `/` up to, not including, that type plus `0`. A range rather than `LIKE`
keeps every character of the type literal. At most eight `uses:` values go to
the index, longest first, and `matchWorkflow` checks the rest. Stored and
queried keys take one mapping (lowercased, NUL replaced, lone surrogates made
well formed), which can merge two keys but never split one, so a lookup only
gains candidates. `tag:` and `workspace:` never reach the index. Like
`candidatesFor`, it is not on the CLI path, since every listed file still needs
a stat; it is kept for phase 4's host-level search. Its `uses:` lookup knows
only the types steps name, so before it goes on any path a `uses:<type>` lookup
must also take the rows naming a definition of that type, or it drops what
`matchWorkflow` accepts.

Adding the tables bumped the index's stored-form version to 3, so every row,
behavior rows included, is rebuilt once.
`behavior_index_parse_version_rules_test.ts` pins the workflow parse with the
definition parse. `BehaviorIndex` keeps its name, though it now holds workflows
too: a rename touches every caller of the index and is a change of its own.

## Application service

`crossWorkspaceWorkflowSearch`, in its own file beside
`src/libswamp/workspace/cross_workspace_search.ts`, mirrors
`crossWorkspaceBehaviorSearch`. The kind-independent parts, choosing
workspaces, the per-workspace timeout and the concurrency loop, live in
`cross_workspace_scan.ts`, which both services call: the same
registry read, per-workspace timeout, cancellation and `scanned`/`skipped`
reply. A search for both kinds runs one walk per workspace and splits its
result, so the start page's combined search costs one scan, not two.

The workflow search also reads each workspace's definitions through an
`IndexedBehaviorSource` on the same index file, beside its workflows and under
the same signal, to resolve [types through a
definition](#types-reached-through-a-definition). The definition read gets
three quarters of the workspace's timeout, so a slow one costs only
resolution. If it is skipped, too large, stopped or fails, the workspace still
answers with the types its steps name, and its `scanned` entry carries
`unresolvedDefinitionTypes` with the reason, listed under "Not searched" in log
mode. Its `forgetUnregistered` runs beside the workflow source's.

Both services, and current-repo `workflowSearch`, add the behavior search's
[scope warnings](cross-workspace-behavior-search.md#scope-warnings), built by
the same domain function. Here `foreign_filter` fires for `type:`, which only
the behavior search knows. Filter names ignore case, as in the behavior query,
because the two share a tokenizer.

## Start page

`start.behaviors.search` becomes `start.search`, with
`kinds: ("behaviors" | "workflows")[]` (default both) beside `query` and
`workspaces`. The reply carries `behaviors` and `workflows` result lists, each
capped and with its own total, and one `scanned` and `skipped`. The page is the
request's only client and ships in the same binary, so the rename needs no
compatibility path. Sign-in, the one-search-per-socket slot, cancellation and
shutdown are unchanged, so a behavior search and a workflow search never race
for the slot. Query syntax per kind: the page sends one query string, and the
server parses it once per kind; a filter one kind does not know is free text
for that kind.

The security note carries over: every value is rendered as text, and no result
text reaches a task, brief or launch prompt.

## Phases

1. Domain, scan and CLI: `parseWorkflowText`, the combined walk with
   re-measured limits, `WorkspaceWorkflowSource` over the live scan, the
   application service, and `workflow search --all-workspaces` /
   `--workspace`. (swamp-club#5482) Shipped first, split out of it:
   `WorkflowQuery` on the shared tokenizer, `WorkflowSummary` with static
   references, `matchWorkflow`, and current-repo workflow search on
   `matchWorkflow` for the CLI, serve and MCP. (swamp-club#5492)
2. The index: the workflows table, references table, FTS5 and parse-version
   bump, behind the same port. (swamp-club#5483)
3. The start page: `start.search` with `kinds`, and the page's Search tab with
   the kind choice and workflow rows. (swamp-club#5484)
4. Serve and MCP join the behavior search's own phase 4, behind access
   control. No separate work is planned here.

## Tests each phase adds

- **Property tests.** `WorkflowQuery` prints and parses back to itself, and
  splits any input exactly as `BehaviorQuery` does. `matchWorkflow` never gains
  results when a filter is added, and its results don't depend on input order.
  A `WorkflowSummary` never holds an expression: generated workflows with
  `${{` in every reference field produce no references and set
  `dynamicReferences`. In phase 2, an index-backed search returns what a live
  scan returns.
- **Unit tests.** `uses:` by name, by type prefix and by nested workflow name;
  a workflow `parseWorkflowText` rejects counts as broken and is never logged
  one by one; the combined walk stops between files on abort and answers
  `stopped` for both kinds.
- **Integration tests.** A temp registry with workflows in several workspaces,
  a missing folder and a managed config: results, scanned and skipped. In
  phase 3, `start.search` for each kind and both, and a hostile workflow name
  and description returned verbatim.
- **Architecture rules.** `parseWorkflowText` and the scan never import the
  extension loader or the workflow repository.
- **UAT.** `workflow search --all-workspaces` in `swamp-uat`, and an
  adversarial test for a workspace whose `workflows/` holds a symlink out of
  the repo.

## Why

- **One tokenizer, two filter sets.** Users type the same syntax in both
  searches; a filter that means nothing for workflows, `type:`, reads as text
  rather than failing.
- **Static references only.** `uses:` must be answerable from one file's row.
  Expressions and nested expansion need the run's context, so the result says
  so rather than guessing.
- **One walk, two ports.** The ports stay per primitive, as the behavior doc
  promised, while a combined search reads each folder once.
- **One request with `kinds`.** One scan pass, one cancellation slot and one
  reply, instead of two requests racing for the socket's single slot.

## Known limits

- `uses:` does not follow nested workflows or resolve expressions.
- `uses:<name>` compares the recorded reference as written, so it misses a step
  that names its definition by id; `uses:<type>` resolves ids.
- Across workspaces, auto-definitions are not read, so a step naming one
  matches `uses:<type>` only in its own repo.
- Workflows from extension sources and pulled extensions are not searched; a
  workspace holding them is reported with `unsearched`.
- An extension-workflows folder outside the workspace is not searched, though
  the local repo reads it; it is reported `outside_workspace`.
- A link to a workflow file outside the workspace is counted broken, where
  `ExtensionWorkflowRepository` follows it.
- A managed-config workspace is skipped, as for behaviors.

## Where the code will live

| Layer          | Path                                                                                   |
| -------------- | -------------------------------------------------------------------------------------- |
| Domain         | `src/domain/workflows/workflow_query.ts`, `workflow_summary.ts`, `workflow_match.ts`, `workspace_workflow_source.ts`; the tokenizer moves out of `src/domain/models/behavior_query.ts` into `src/domain/models/query_tokens.ts` |
| Infrastructure | `definition_scan_source.ts` (combined walk), `workflow_file_parse.ts`, `workflow_scan_source.ts`, `behavior_index.ts` (workflow tables), `indexed_workflow_source.ts`, `indexed_source_support.ts` |
| Application    | `src/libswamp/workspace/cross_workspace_workflow_search.ts`, beside `cross_workspace_search.ts`; shared helpers in `cross_workspace_scan.ts` |
| CLI            | `src/cli/commands/workflow_search.ts`, `src/presentation/renderers/workflow_search.tsx` |
| Serve          | `src/serve/handlers/workflow_handlers.ts` (current-repo search moves onto `matchWorkflow`) |
| Server         | `src/serve/start/start_server.ts`, `start_behavior_search.ts` becomes `start_search.ts` |
| Browser        | `packages/dashboard/src/views/start/BehaviorSearch.tsx`, `behavior_search.ts`          |
