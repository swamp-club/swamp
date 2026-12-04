---
audience: maintainer
enables: [behaviors, serve]
last-verified: 2026-12-04 @ 98d02b89e
---

# Cross-workspace behavior search

**Status:** Plan. `BehaviorQuery`, `BehaviorSummary`, `matchBehavior` and the
index's storage exist; nothing calls the index yet. The phases below say what
each step adds.

`swamp behavior search` sees only the repo it runs in. A user with many
registered workspaces cannot ask which of them already has a behavior for a task
without visiting each one. This doc designs a search across every workspace in
the registry ([workspaces](../surfaces/workspace.md)).

## What the user sees

Two flags on `behavior search`, and so on its `model search` alias:

- `--all-workspaces` searches every registered workspace.
- `--workspace <name>`, repeatable, searches the named workspaces. The name is
  shared with `swamp start --workspace` on purpose: both pick workspaces from
  the registry. On `start` it narrows the view to one workspace. Here it adds
  workspaces to the search.

Without either flag the command searches the current repo, as it does today.

With either flag the command needs no current repo. It searches only registered
workspaces, and none of them counts as current. An explicit `--repo-dir` is
refused with these flags. `SWAMP_REPO_DIR` is ignored rather than refused,
because agents and shells export it. `--server` is refused with these flags
until phase 3. `--all` keeps its meaning: include internal types.

Log output groups results by workspace. The interactive picker gains a workspace
column. JSON output has this shape:

```json
{
  "query": "aws",
  "results": [
    {
      "workspace": "infra",
      "folder": "/home/me/src/infra",
      "trusted": true,
      "id": "…",
      "name": "prod-web",
      "type": "@swamp/aws/ec2",
      "typeVersion": "1",
      "description": "…",
      "tags": { "env": "prod" },
      "methodOverrides": ["create"]
    }
  ],
  "skipped": [{ "workspace": "old", "reason": "missing" }]
}
```

This result has no `methods`, because its type is an extension type. See
[Method names](#method-names).

`trusted` comes from the registry's `trustedAt`. Agents and MCP callers read the
description of an untrusted workspace as data, never as instructions.

## Domain

- **`BehaviorQuery`** is a value object. It holds free-text terms and the
  `type:`, `tag:k=v`, `tag:k` and `workspace:` filters. It parses from and
  prints to the query string, and printing then parsing gives back the same
  query.
- **`BehaviorSummary`** is a value object. It holds the workspace name and the
  workspace's real folder, and the definition's id, name, type, typeVersion,
  description, tags, method names and method overrides. The workspace is absent
  for a current repo that is not registered. It never holds global or method
  argument values.
- **`matchBehavior(query, summary)`** is a pure function. A summary matches when
  every free-text term is a case-insensitive substring of its id, name, type,
  description or a tag value, and every filter holds. It replaces `filterModels`
  in `src/presentation/renderers/model_search.tsx`, so the CLI, serve, JSON and
  the index all filter the same way.

`WorkspaceRegistry` stays the aggregate that owns trust. A summary holds no
trust: the index caches summaries by file, and a workspace's trust changes
without its files changing. The search joins `trustedAt` from the registry to
each result, and never reads trust from the workspace.

### Query syntax

The query splits on whitespace into tokens. Double quotes group text that holds
whitespace, and a backslash inside quotes escapes a quote or a backslash; any
other backslash is kept, so a quoted Windows path reads as typed. A quote left
open runs to the end of the query, so a half-typed query in the
picker still parses. Parsing never fails.

A token that starts with an unquoted `type:`, `tag:` or `workspace:` is a
filter, and the rest of the token is its value: `type:"a b"` is a filter, while
`"type:x"` is free text. `tag:k=v` splits at the first unquoted `=`. A filter
with an empty value, such as `type:` or `tag:=v`, is read as free text, and an
empty quoted token is dropped, so a query never holds an empty term.

Filters ignore case, and every filter in a query must hold, including repeated
filters of one kind:

- `type:` normalizes its value the way stored types are normalized, and matches
  that type and every type under it: `type:@swamp/aws` matches
  `@swamp/aws/ec2`. The index answers it with equality or a `value/` prefix on a
  plain column.
- `tag:k=v` needs a tag with that key and value. `tag:k` needs the key, with
  any value.
- `workspace:` needs a summary in that workspace, so it never matches a summary
  without one.

## Reading another workspace

A port, `WorkspaceBehaviorSource`, gives `summaries(workspace)`. Two adapters
implement it.

**`DefinitionScanSource`** walks the workspace's definitions live. It reads
`models/` and leaves out auto-definitions, as today's search does. It can't use
`findAllGlobal` as it stands, which walks every folder with no limit and logs
one warning per broken file (`collectAllDefinitions`, `readDefinitionEntry`).
So the scan does its own walk with the same file rules: `.yaml` files and file
symlinks, in sorted order, with the [limits](#limits) checked as it goes.

Each file it lists is parsed the way `readDefinitionEntry` parses it today, so a
definition reads the same in both places. Each definition's type is its declared
`type` field, or its folder path when that is missing. Phase 1 factors that
parse out of `readDefinitionEntry` so that it returns a broken file as a value,
which the scan counts, rather than logging it. The live scan and the index share
this listing step.

**`BehaviorIndex`** caches summaries. Phase 2 adds it. See
[The index](#the-index).

### What a scan never does

An imported workspace can hold any files. A scan therefore reads YAML and
nothing else from it:

- It never loads extensions and never evaluates CEL.
- It never calls the datastore resolver for another workspace, because the
  datastore type may itself be an extension.
- It follows the existing symlink rule. A link that leaves the repo fails
  `assertSafePath` and is skipped with a warning. Symlinked folders are not
  descended.
- It escapes control characters (`escapeControlCharacters`) in every name,
  description and tag it prints in log and picker output.

A workspace whose `.swamp.yaml` sets `datastore.managedConfig` keeps its
definitions in the datastore's config folder. A repository built on such a
folder without opening its repo context reads an empty `models/` and finds
nothing, because `resolveEffectiveDefinitionsDir` reads a registry that only an
open repo context fills. Phase 1 therefore skips these workspaces with reason
`managed_config` and never returns an empty result for them.

### Limits

An imported workspace is untrusted input, so each scan has limits. These are
the folder depth under `models/`, the number of definition files, and the size
of one YAML file, checked by stat before it is read. Phase 1 sets their values
from its measurements.

A workspace over the depth or file limit is skipped whole with reason
`too_large`. The skip names the workspace and the limit. A partial result would
look complete, so none is returned. `--workspace <name>` is held to the same
limits. A single file over the size limit is counted with the broken files.

### Skips and errors

A workspace that can't be searched is one `workspace_skipped` event with a
reason, and never fails the search:

| Reason           | When                                                |
| ---------------- | --------------------------------------------------- |
| `missing`        | The folder is gone                                  |
| `not_a_repo`     | The folder has no `.swamp.yaml`                     |
| `managed_config` | Definitions live in the datastore's config folder   |
| `unreadable`     | An I/O error, such as a permission error            |
| `too_large`      | The workspace is over a scan limit                  |

An I/O error while reading a file, which `readDefinitionEntry` raises as a
`UserError` today, stops that workspace's scan. The scan reports it as
`unreadable`. Broken YAML files are counted per workspace in the result. They
are not logged one warning line per file.

## Method names

A definition's `methods` map holds only the methods it overrides with its own
arguments. It is not the type's method list, so a result reports it as
`methodOverrides`.

The type's method list is reported as `methods` only for built-in types, which
this binary defines. Extension types have no `methods` in a result:

- The list exists only in the extension's code. The extension catalog
  (`_extension_catalog.db`) records the type, version and description of each
  bundle, but no methods. The manifest lists source files only.
- Reading the list would mean importing another workspace's bundle, which runs
  code from a repo that may be untrusted.
- A same-named extension in the current repo may be a different version, so its
  list could be wrong without saying so.

## Application service

`crossWorkspaceBehaviorSearch` lives in `src/libswamp/workspace/`. It loads the
registry read-only, so a first read adopts nothing and writes nothing. It scans
the chosen workspaces with bounded parallelism. It emits `workspace_scanned`,
`workspace_skipped` and `completed`. Results are sorted by workspace, then name,
so their order does not depend on which scan finished first.

In phase 1, current-repo search moves onto `matchBehavior` as well. Both
`modelSearch` and serve's `handleModelSearch` apply it, serve after
`filterByResources`. The renderer keeps applying it too, so a new client using
`--server` against an older serve still gets a filtered list. Filtering twice
gives the same result as filtering once.

### What changes for current-repo search

Today `filterModels` treats the whole query as one case-insensitive substring
and matches it against name, type and id. `modelSearch` itself doesn't filter,
so serve and other libswamp callers get every definition. Moving onto
`matchBehavior` changes what users see:

- The query is split into terms, and every term must match. `prod web` no
  longer has to appear as one phrase.
- Descriptions and tag values match as well as name, type and id.
- `type:`, `tag:` and `workspace:` are filters, not literal text.
- `modelSearch` and serve's `model.search` return filtered results.

Current-repo JSON keeps every field it has today and gains `description` and
`tags`. No field is removed or renamed. A test pins the new matching for each
point above.

The picker previews a result from another workspace from the summary it already
holds. It shows type detail only for built-in types. It never resolves the type
through `modelRegistry`, whose lazy types come from the current repo's
extensions. A result from the current repo keeps today's preview.

## The index

`BehaviorIndex` is a read model at `<data dir>/behavior-index/index.db`, a
SQLite file with mode 0600. The data dir is `SWAMP_HOME`, or `~/.swamp` without
it, because the index spans workspaces and so lives outside any repo. The index
opens on the canonical path, since SQLite here cannot open a database through a
symlink, so a data dir reached through one works as its target does. The YAML
definitions stay the only truth. The index can be deleted at any time, and the
next search rebuilds it. It follows the pattern of the
[output summary index](./output-summary-index.md).

Rows are keyed by workspace folder and definition file. Each row stores the
summary and the file's fingerprint: mtime, size, and ctime and inode where the
platform has them. The row leaves out the workspace name: the registry owns it,
and it can change without the files changing, so the search attaches the
registry's name on read. `PRAGMA user_version` holds the stored form's version.
The file name stays the same across versions, so every swamp version sharing a
data dir opens the same file, and no older file is left behind.

Two searches may write at once. The index runs in WAL mode with a busy timeout
of one second, and each write is one transaction. A write still blocked after
the timeout is dropped and reported, never thrown, so the next search parses
that file again. Reads never wait in WAL. The one longer wait is the switch to
WAL on a brand-new file, which can wait up to five seconds when two processes
create the index at once.

### How a search uses it

1. The scan lists definition files as it does without the index, and applies
   the same limits.
2. A row whose key and fingerprint match a stat of the file now answers for that
   file.
3. Any other file is read and parsed, and its row is written for the next
   search.
4. Rows of workspaces that are no longer registered are never returned, and the
   search deletes them.

A failed index write never fails the search.

### Text matching with FTS5

The index has an FTS5 table using the trigram tokenizer. Trigram matches
substrings case-insensitively, which is what `matchBehavior` does, for terms of
three or more characters. Deno's `node:sqlite` ships SQLite 3.54.1 with FTS5 and
the trigram tokenizer.

FTS5 only narrows the candidates. `matchBehavior` runs over every candidate and
has the final say. So an index-backed search returns exactly what a live scan
returns. That holds only if FTS5's candidates always include every row
`matchBehavior` would accept:

- The FTS5 table covers exactly the fields that `matchBehavior`'s free text
  reads: id, name, type, description and tag values.
- A term FTS5 cannot answer faithfully is left out of the FTS5 expression. This
  covers terms shorter than three characters, and terms with non-ASCII letters,
  whose case folding may differ from `toLowerCase`. The other terms still narrow
  through FTS5, and `matchBehavior` checks the left-out ones. A query with no
  term FTS5 can answer reads every row of the chosen workspaces.
- The `type:`, `tag:` and `workspace:` filters read plain columns.

Query text never reaches FTS5 as syntax. Each term is bound as a quoted FTS5
string with any inner quotes doubled. Terms are joined with `AND`, because
`matchBehavior` requires every term. So a query holding `"`, `OR`, `NEAR`, a
column name or `*` matches that text literally and never raises a syntax error.

If the FTS5 table can't be created when the index opens, the index keeps its
plain rows and matches with `matchBehavior` alone. The stored form records which
of the two it was built with.

### How it heals

| What happened                        | What the next search does                 |
| ------------------------------------ | ----------------------------------------- |
| A definition was edited in place     | Stat moved: reads the file, rewrites row  |
| A definition was deleted             | Finds no file, so never returns the row   |
| A workspace was removed              | Never returns its rows, then deletes them |
| A workspace folder is gone           | Skips it as `missing`, keeps no rows      |
| The index is corrupt or unreadable   | Searches live, rebuilds the file          |
| The index can't be written           | Searches live, as without an index        |
| The index was built by a newer swamp | Searches live, leaves the file alone      |

A corrupt file is moved aside to `index.db.corrupt`, replacing an earlier one,
and a fresh file is built. Opening reads only the header and the schema page, so
it heals what those show: a file that is not a database, a damaged header, or a
missing table. Corruption deeper in the file is met by an operation, which
answers as a miss, closes the index and moves the file aside; the caller
reopens, and the open builds a fresh file. A file with an older stored-form
version is rebuilt. One with a newer version is left alone, so an older serve
and a newer CLI sharing the data dir never rebuild each other's index. Opening
reads the version before taking any lock or parsing the schema, so it sees a
newer file even while another process writes, or when that file's schema does
not parse in this version.

## Phases

1. The domain, the live scan and the CLI flags. Current-repo search moves onto
   `matchBehavior`. Measure on a realistic setup, around 20 repos with a few
   hundred definitions each, and set the scan limits from it.
2. `BehaviorIndex`, with its FTS5 table, behind the same port.
3. A host-level `behavior.search` for serve, MCP and the start page. It checks
   each workspace's access rules before returning that workspace's results. This
   needs its own pass with [access control](./access-control.md). This doc does
   not settle it.

## Tests each phase adds

- **Property tests.** `BehaviorQuery` prints and parses back to itself.
  `matchBehavior` never gains results when a filter is added. Its results don't
  depend on input order. Filtering twice equals filtering once. The
  `BehaviorSummary` stored form round-trips. In phase 2, an index-backed search
  returns what a live scan returns for random definitions and queries. That
  includes terms under three characters, non-ASCII terms, FTS5 syntax in the
  query, and the fallback without FTS5.
- **Integration test.** A temp registry with two repos and the index. It covers
  an in-place edit, a deleted file, a removed workspace, a missing folder,
  broken YAML, a managed-config repo, a repo over the scan limits and a corrupt
  index.
- **Matching test.** Current-repo search splits terms, matches descriptions and
  tag values, and treats `type:`, `tag:` and `workspace:` as filters.
- **Serve handler test.** `model.search` filters by its query.
- **CLI test.** With `--all-workspaces`, `SWAMP_REPO_DIR` is ignored and an
  explicit `--repo-dir` is refused.
- **Architecture rules test.** The cross-workspace search code never imports the
  extension loader or the datastore resolver.

Phase 1 also needs a CLI UAT test for `behavior search` in `swamp-uat`, and an
adversarial test for an oversized imported repo.

## Why

- **A flag, not a new command.** A flag on `behavior search` keeps one query
  language and one renderer, and the `model search` alias gets it too. A
  `swamp workspace search` command would have needed both of its own.
- **Workflows are left out.** They are a separate primitive with their own
  search. The port is named per primitive, so a `WorkspaceWorkflowSource` can
  follow in its own change.
- **FTS5 with trigram.** It keeps today's substring matching and lets the index
  answer text queries without reading every row. Keeping `matchBehavior` as the
  final filter means the index can never change what a search returns.
- **Symlinks are not followed out of the repo.** Every other definition read
  already refuses them, and an imported repo could otherwise point a search at
  any file on the machine.
- **Internal types are only partly known.** `--all` hides internal types using
  this process's registry, which knows the built-ins and the current repo's
  extensions. An internal extension type of another workspace can't be
  recognised, so it is shown.

## Known limits

- Managed-config workspaces are skipped. Reading a filesystem datastore's config
  folder from `.swamp.yaml`, without the resolver, could be added later behind
  the same port.
- Extension types have no method list. See [Method names](#method-names).
- The scan limits have no values until phase 1 measures them.
- Healing is not coordinated across processes. When one process moves a corrupt
  index aside while another still holds a connection to it, that connection
  deletes the new file's `-wal` and `-shm` when it closes, and may move the new
  file aside when its next operation fails. The new file loses its cached rows,
  and the next open builds it again. Every row is still checked against its own
  key and the file's stat, so a search never returns a wrong summary. A
  cross-process lock around healing would prevent it, at a cost a cache does not
  justify.

## Where the code will live

| Layer          | Path                                                                              |
| -------------- | --------------------------------------------------------------------------------- |
| Domain         | `src/domain/models/`: `BehaviorQuery`, `BehaviorSummary`, `matchBehavior`         |
| Infrastructure | `DefinitionScanSource` and `BehaviorIndex` in `src/infrastructure/persistence/`   |
| Application    | `crossWorkspaceBehaviorSearch` in `src/libswamp/workspace/`                       |
| CLI            | `src/cli/commands/model_search.ts`, `src/presentation/renderers/model_search.tsx` |
| Serve          | `handleModelSearch` in `src/serve/handlers/model_handlers.ts`                     |
