---
audience: maintainer
enables: [behaviors, serve]
last-verified: 2026-12-07 @ 925d4e2f9
---

# Cross-workspace behavior search

**Status:** Phases 1 and 2 are built: the domain (`BehaviorQuery`,
`BehaviorSummary`, `matchBehavior`), current-repo search on `matchBehavior`, the
live scan (`DefinitionScanSource`) with measured limits, the application service,
the CLI flags, and `BehaviorIndex`, which a cross-workspace search now reads
through (`IndexedBehaviorSource`). FTS5 narrowing is built but not on the CLI
path; see [Text matching with FTS5](#text-matching-with-fts5). Phase 3 is
built: the start socket's `start.behaviors.search` request and the start
page's Search behaviors tab. Phase 4 is not started.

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
There, `--auto` adds the auto-definitions and `--state` always includes them
([finding behaviors by lifecycle state](./lifecycle-state-search.md#auto-definitions)).
Both are refused with either flag.

With either flag the command needs no current repo. It searches only registered
workspaces, and none of them counts as current. CLI startup leaves the current
repo alone as well: it sets up no extension loaders and reconciles no extension
catalog for it. An explicit `--repo-dir` is refused with these flags.
`SWAMP_REPO_DIR` is ignored rather than refused, because agents and shells
export it. `--server` is refused with these flags until phase 4. `--all` keeps
its meaning: include internal types.

Log output groups results by workspace. Each picker row leads with the
definition name, then its type, then the workspace cut to 16 characters in the
middle; the workspace is left out when every result comes from one workspace. A
row from an untrusted workspace starts with `!`, explained in the help bar.
After the picker closes the command lists skipped workspaces, each with a
plain-English reason, and broken-file counts. When no workspace could be
searched, it prints those skips instead of opening the picker.

The picker opens only when stdin and stdout are both terminals. Piped or
redirected from a terminal, the command prints a plain list and exits: one line
per result, in workspace order, in the picker's column order (name, type,
workspace) but with the workspace never cut and `(untrusted)` after an untrusted
one, then the tags; then a count and the same skip and broken-file lines. A
`workspace:` filter that names no registered workspace says so rather than
reporting an empty registry. Without a terminal on stdin the output is JSON, as
for every search.

JSON output keeps each skip's reason code and has this shape:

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
  "scanned": [{ "workspace": "infra", "brokenFiles": 0, "matched": 1 }],
  "skipped": [
    { "workspace": "old", "reason": "missing" },
    {
      "workspace": "big",
      "reason": "too_large",
      "limit": { "name": "files", "value": 5000 }
    }
  ],
  "warnings": []
}
```

This result has no `methods`, because its type is an extension type. See
[Method names](#method-names). `scanned` gives each searched workspace's count
of broken definition files, including files it could not read, which log output
lists under the results.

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

On the command line the query may span several arguments
(`behaviorQueryTextOf`), joined by the rule workflow search uses: a `type:`,
`tag:` or `workspace:` argument that holds a space stays a filter, and any other
becomes one phrase. A single argument is the whole query, unchanged, so
`swamp behavior search "web tier"` is two terms.

A token that starts with an unquoted `type:`, `tag:` or `workspace:` is a
filter, in any letter case: `TAG:env=prod` is the filter `tag:env=prod`. Only
ASCII letters fold, so no other character can spell a prefix. The rest of the
token is the filter's value: `type:"a b"` is a filter, while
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

A port, `WorkspaceBehaviorSource`
(`src/domain/models/workspace_behavior_source.ts`), gives
`summaries(workspace, signal?)`: the workspace's summaries with a count of its
broken files, a skip with a reason, or `stopped`. It never throws for a
workspace it cannot read. Once the signal aborts, the scan stops between files
and answers `stopped`, a kind of its own so it can never be read as a skip; the
index adapter then changes no rows, since the scan saw only part of the folder.
Two adapters implement it.

**`DefinitionScanSource`** walks the workspace's definitions live. It reads
`models/` and leaves out auto-definitions, as a plain search does. Those are in
the workspace's datastore, which may be a shared folder or a bucket, and the scan
never resolves another workspace's datastore. They would also count toward its
limit on files, over which a workspace is skipped whole. It can't use
`findAllGlobal` as it stands, which walks every folder with no limit and logs
one warning per broken file (`collectAllDefinitions`, `readDefinitionEntry`).
So the scan does its own walk with the same file rules: `.yaml` files and file
symlinks, in sorted order, with the [limits](#limits) checked as it goes.

Each file it lists is parsed by `parseDefinitionText`
(`definition_file_parse.ts`), which `readDefinitionEntry` also calls, so a
definition reads the same in both places. Each definition's type is its declared
`type` field, or its folder path when that is missing. The parse returns a
broken file as a value, which the scan counts and `readDefinitionEntry` logs. It
lives in its own module because the import closure of
`yaml_definition_repository.ts` reaches the extension auto-resolver and the
model registry, which a scan must never load. Listing (`listDefinitionFiles`) is
separate from parsing, so the live scan and the index share it.

The scan leaves `methods` unset in each summary. The application service fills
it for built-in types.

**`IndexedBehaviorSource`** puts `BehaviorIndex` in front of the live scan. It
runs the scan's own walk, limits and per-file rules (`scanWorkspace`), and
answers a file from the index only while a stat of the file matches its row. See
[The index](#the-index).

### What a scan never does

An imported workspace can hold any files. A scan therefore reads YAML and
nothing else from it:

- It never loads extensions and never evaluates CEL.
- It never calls the datastore resolver for another workspace, because the
  datastore type may itself be an extension.
- It follows the existing symlink rule, checked for every file when it is read
  rather than trusted from the listing. Each file is resolved once, and a
  resolved path that leaves the repo, through a link on the file or on a folder
  above it, fails `assertSafePath` and is counted with the broken files, with no
  warning per file. The resolved path is opened with `O_NOFOLLOW`, so a link
  swapped in as its last component after the check fails the open and is
  counted broken too. A `models/` link that leaves the repo skips the workspace
  as `unreadable`. Symlinked folders are not descended.
- It sorts I/O errors by their `code` alone (`hasIoErrorCode`), never by the
  message, which carries a path that may name an error code.
- It counts a file holding any YAML alias with the broken files. Zod revalidates
  every shared object an alias makes, so aliases nested under a recursive schema
  such as `inputs` cost exponential time in a small file. The alias check leaves
  duplicate keys to the definition parse, which refuses them, because the
  `yaml` package's own duplicate-key check is quadratic in the keys of one
  mapping.
- It opens every file it reads, `.swamp.yaml` included, non-blocking through
  `node:fs`, and takes the regular-file and size checks from the open
  descriptor, reading from that same descriptor. A FIFO swapped in at any point
  opens at once and is refused, so no open can hold a thread waiting for a
  writer.
- It escapes control characters (`escapeControlCharacters`) in every name,
  description and tag it prints in log and picker output. A description keeps
  its newlines and tabs (`escapeControlCharactersInText`): the picker pins the
  summary above it and scrolls it, and the scrollback indents each line under
  the summary.

A workspace whose `.swamp.yaml` sets `datastore.managedConfig` keeps its
definitions in the datastore's config folder. A repository built on such a
folder without opening its repo context reads an empty `models/` and finds
nothing, because `resolveEffectiveDefinitionsDir` reads a registry that only an
open repo context fills. Phase 1 therefore skips these workspaces with reason
`managed_config` and never returns an empty result for them. It applies the
check `resolveManagedConfigPaths` uses to choose the definitions folder:
`managedConfig` is set only when it is the boolean `true`. A string such as
`"true"` or an `${{ env.… }}` expression leaves definitions in `models/`, so the
scan reads them. `resolveManagedConfig` reads strings more loosely, but only to
gate vault expressions. The scan parses `.swamp.yaml` itself rather than through
`RepoMarkerRepository`, which warns and refuses on keys a scan does not need.

### Limits

An imported workspace is untrusted input, so each scan has limits. These are
the folder depth under `models/`, the number of definition files, the number of
directory entries of any kind (so a folder of non-YAML files is bounded too),
the size of one YAML file, checked by stat before it is read, and the bytes of
definition files read across the workspace, which bounds what its summaries
hold.

A workspace over the depth, file, entry or total byte limit is skipped whole
with reason `too_large`. The skip names the workspace and the limit. A partial
result would look complete, so none is returned. `--workspace <name>` is held to
the same limits. A single file over the size limit is counted with the broken
files.

The values in `DEFAULT_DEFINITION_SCAN_LIMITS` come from measuring the scan with
`scripts/bench_definition_scan.ts`. It scans 20 synthetic repos of 200 to 400
definitions, whose file sizes and folder depths follow the largest real repo
available (229 definitions, 0.5 MiB, largest file 55 KiB, 4 folders deep), that
real repo itself, and workspaces built to sit at each limit in its costliest
shape. The costliest shape is dense flow-style YAML, such as
`k: {a: {b: [1, {c: [2, 3]}]}}` on every line. The numbers below were measured
on Linux with Deno 2.9.8 on an AMD Ryzen AI MAX+ 395, with the fixtures on
tmpfs and a warm cache, so I/O was at its fastest. Slower disks, a cold cache
and Windows are left to the margins.

| Limit                | Value  | Largest realistic | A workspace at the limit                           |
| -------------------- | ------ | ----------------- | -------------------------------------------------- |
| Folder depth         | 64     | 4                 | 50,000 entries, 64 deep: 0.1 s                     |
| Definition files     | 10,000 | 397               | Small files: 1.3 s; all over the size limit: 0.4 s |
| Directory entries    | 50,000 | 621               | 0.1 s                                              |
| Bytes in one file    | 1 MiB  | 55 KiB            | Costliest shape: about 1.2 s and 375 MiB to parse  |
| Bytes in a workspace | 8 MiB  | 0.9 MiB           | Costliest shape: 9.5 s, up to 1.3 GiB peak RSS     |

Each limit sits well above the largest realistic workspace: at least 10 times,
except the workspace byte limit at about 9 times. That limit is the one that
bounds scan time. The costliest shape parses at about 1.2 s per MiB against
about 0.2 s per MiB for realistic definitions, and 8 MiB already holds about
3,400 definitions of the real repo's average size. A higher limit would let a
workspace that is within every limit outlast the scan timeout (see
[Application service](#application-service)). Depth and entries cost almost
nothing on their own: the entry limit bounds the walk, and depth only refuses
absurd trees. The byte limit is reached before the file limit unless the files
average under about 800 bytes.

Peak memory follows the largest file being parsed more than the total. The
alias check builds a full document for each file, so the file size limit bounds
it. Each file is also parsed synchronously, so that limit bounds the longest
stretch one file can hold the thread, and no timer can cut it short.

### Skips and errors

A workspace that can't be searched is one `workspace_skipped` event with a
reason, and never fails the search:

| Reason           | When                                                |
| ---------------- | --------------------------------------------------- |
| `missing`        | The folder is gone                                  |
| `not_a_repo`     | No readable `.swamp.yaml` mapping, or not a folder  |
| `managed_config` | Definitions live in the datastore's config folder   |
| `unreadable`     | An I/O error on the folder, marker or listing       |
| `too_large`      | The workspace is over a scan limit                  |
| `timed_out`      | The scan ran past the search's per-scan timeout     |

A definition file that gives an I/O error, such as a permission error, is
counted with the broken files and the scan goes on, so one file cannot hide the
rest of the workspace. Running out of file descriptors (`EMFILE`, `ENFILE`) is
about the process, not the file, so it still reports `unreadable`. Broken YAML
files are counted per workspace in the result. They are not logged one warning
line per file.

### Scope warnings

A scope that cannot be what the user meant still returns its empty result and
exits 0, because a filter narrows and never refuses. The search adds a warning
that says why. `completed` carries `warnings`; JSON prints each warning with its
`code`, its fields and a `message`, and log output prints them after the picker
closes, or before a plain list. When a `workspace:` filter leaves no workspace
to search, the warning that says why takes the place of the generic "No
registered workspace matches" line.

| Code                              | When                                                                               |
| --------------------------------- | ---------------------------------------------------------------------------------- |
| `contradictory_workspace_filters` | Two different `workspace:` values, which no result can satisfy                     |
| `unknown_workspace`               | No registered workspace has the `workspace:` name; `suggestion` is the closest one |
| `workspace_not_searched`          | The workspace is registered but outside what was searched; `scope` says which      |
| `named_workspace_skipped`         | A workspace named with `--workspace` was skipped; `reason` is the skip reason      |
| `foreign_filter`                  | A term starts with a filter only the workflow search knows (`uses:`)               |

`SearchScopeWarning` (`src/domain/workspace/search_scope_warnings.ts`) is a
value object with no wording. The CLI words each code with `--workspace` as the
remedy, except over `--server`, which refuses that flag; `/mcp` names the other
workspace's own endpoint, since its `workspace` argument answers only for the
endpoint's workspace. `named_workspace_skipped` never fires for
`--all-workspaces`, and log output leaves it to the skip list, which gives the
reason in plain words. A serve reply's warnings are read entry by entry: a code
this build does not know, or a malformed entry, is dropped rather than failing
the reply.

Current-repo search warns too. On the CLI it reads registered names, so it can
call a name unknown and suggest one. Serve passes no registry: its warnings
name only the query's values and the repo's own registered name, so a remote
caller learns nothing about the host's other workspaces. The start page does not
show warnings yet.

An unknown `--workspace` name is still an error with code `not_found`, and the
message adds `Did you mean "<name>"?` when a registered name is close.

## Method names

A definition's `methods` map holds only the methods it overrides with its own
arguments. It is not the type's method list, so a result reports it as
`methodOverrides`.

The type's method list is reported as `methods` only for built-in types, which
this binary defines, with `globalArgumentsSchema`, in the same shape as a
current-repo result. The CLI reads them from the registry without loading it,
so the current repo's extensions never describe another workspace's result.
Extension types have no `methods` in a result:

- The list exists only in the extension's code. The extension catalog
  (`_extension_catalog.db`) records the type, version and description of each
  bundle, but no methods. The manifest lists source files only.
- Reading the list would mean importing another workspace's bundle, which runs
  code from a repo that may be untrusted.
- A same-named extension in the current repo may be a different version, so its
  list could be wrong without saying so.

## Application service

`crossWorkspaceBehaviorSearch` lives in `src/libswamp/workspace/`. It loads the
registry read-only, so a first read adopts nothing and writes nothing. It
searches every registered workspace or a list of names. A name that is invalid
or not registered fails the search before any scan runs.

It scans the chosen workspaces with bounded parallelism and puts a timeout
around each scan. A scan that times out is skipped as `timed_out`. The port has
no such reason, because only the service imposes the timeout.

The timeout is a backstop for a filesystem that stalls, such as a hung network
or FUSE mount, whose open or read can block. It is not a size limit: the
[limits](#limits) bound what a scan costs, and a workspace within them finishes
inside the timeout. A FIFO cannot stall a scan on Linux or macOS, because each
file is opened non-blocking, and Windows has no FIFOs.

A scan that times out, or that a stopped search leaves running, is abandoned,
not awaited, and no longer counts against the concurrency bound. Its signal
aborts, so it stops at the next file instead of running on, which matters for
the start page, whose search box cancels a search on every newer query. Deno
cannot cancel a blocked open, so a scan stuck in one still holds one of Deno's
blocking threads until the open returns. The CLI is
unaffected, because it exits when the command ends. A long-lived process such
as serve keeps those threads, and a test that leaves one stuck never exits. That
has to be settled before serve uses this service. A scan that times out while
parsing keeps running until it ends, which the limits bound.

Concurrency defaults to 4 and the timeout to 60 seconds. Parsing runs on one
thread, so past a few scans parallelism only overlaps I/O. A sweep of the 21
measured workspaces took 1.15 s at concurrency 1, 0.91 s at 4, and no less at 8
or 16. Because scans share that thread, n costly scans at once each take about n
times as long as one alone. Four workspaces at the limits in the costliest shape
took 37 s each at concurrency 4, with a peak RSS of 1.9 GiB. 60 seconds leaves a
margin over that and is about 300 times a realistic scan.

A workspace whose name cannot satisfy every `workspace:` filter in the query is
not scanned, because `matchBehavior` would reject all its summaries.
Results are the same as scanning it. A `workspace:` filter stays a filter, not a
selection: a name no workspace has matches nothing and is not an error, but
carries a [scope warning](#scope-warnings). Two different `workspace:` filters
match nothing, because every filter must hold, and warn too.

It emits `workspace_scanned` with the workspace's broken-file count,
`workspace_skipped` with the reason, and `completed`. `completed` also lists the
scanned and skipped workspaces, so JSON output reports skips. Results are sorted
by workspace, then name, then id, so their order does not depend on which scan
finished first. A cancelled search yields `cancelled` rather than a partial
list. It does so at once, without waiting for running scans to time out, and
emits nothing after the abort. A consumer that stops early doesn't wait for
them either.

Each result carries `trusted`, read from the registry's `trustedAt` at search
time. `BehaviorSummary` carries no trust, because a workspace's trust changes
without its files changing.

In phase 1, current-repo search moves onto `matchBehavior` as well. Both
`modelSearch` and serve's `handleModelSearch` apply it, serve after
`filterByResources`. The renderer keeps applying it too, so a new client using
`--server` against an older serve still gets a filtered list. Filtering twice
gives the same result as filtering once.

### What changes for current-repo search

Before phase 1, `filterModels` treated the whole query as one case-insensitive
substring and matched it against name, type and id, and `modelSearch` itself
didn't filter, so serve and other libswamp callers got every definition. All
three now share `filterModelSearchItems`, which applies `matchBehavior`. What
users see:

- The query is split into terms, and every term must match. `prod web` no
  longer has to appear as one phrase.
- Descriptions and tag values match as well as name, type and id.
- `type:`, `tag:` and `workspace:` are filters, not literal text.
- `modelSearch` and serve's `model.search` return filtered results.

In the current repo, `workspace:` matches the name the repo is registered under,
found by comparing real paths with the registry's entries. It matches nothing
when the repo is not registered or the registry can't be read; a broken registry
never fails the search. Serve reads the default config dir's registry, so a
hosted serve whose workspaces are registered only in another config dir answers
as unregistered.

Current-repo JSON keeps every field it has today and gains `description`,
`tags` and, when the repo is registered, `workspace`: its name, never its
folder. No field is removed or renamed. The renderer filters again so that a new
client using `--server` against an older serve still gets a filtered list; that
second pass changes nothing, because each result carries every field
`matchBehavior` reads. An older serve sends no `workspace`, so a `workspace:`
filter against one returns nothing. A test pins the new matching for each point
above.

The interactive picker gets every definition and opens with the query in its
input, so backspacing widens the list. It matches what is typed in two passes:
`type:`, `tag:` and `workspace:` filters always hold, and the rows
`matchBehavior` accepts are the matches, the same rows `--json` returns. Below a
dim divider follow at most 20 similar rows, fuzzy matches over name and type,
so a typo such as `webprd` still finds `web-prod`. The header counts matches
only, with the similar rows as a separate `(+N similar)`. The fuzzy pass never
reads the workspace name, which would match every row of that workspace, nor
the id: ids are UUIDs, which most hex-letter queries such as `db` match as a
subsequence, and the word pass already matches an id by substring. Only the
picker matches fuzzily; JSON, the plain list and serve keep `matchBehavior`
alone.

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

The same file holds workflow rows for
[cross-workspace workflow search](./cross-workspace-workflow-search.md#the-index),
in tables of their own. One stored-form version covers both kinds, so a change
to how either kind of file parses rebuilds every row. Each source writes and
forgets only its own kind's rows.

Two searches may write at once. The index runs in WAL mode with a busy timeout
of one second, and each write is one transaction. A write still blocked after
the timeout is dropped and reported, never thrown, so the next search parses
that file again. SQLite waits out that timeout on the event loop, so after one
busy write a search writes nothing more: a held lock costs a search one timeout,
not one per workspace. The start page passes a busy timeout of 0
(`indexBusyTimeoutMs`), since its one process serves every request and a wait
on the event loop would stall them all. Reads still answer from rows; a write
blocked by another process's lock is dropped at once. Reads never wait in WAL. The one longer wait is the switch to
WAL on a brand-new file, which can wait up to five seconds when two processes
create the index at once.

### How a search uses it

1. The scan lists definition files as it does without the index, and applies
   the same limits.
2. A row whose key and fingerprint match a stat of the file now answers for that
   file. The key is the file's path relative to the workspace's real folder. The
   stat is taken the way the read takes it, and a file answered from a row
   counts its size toward the per-workspace byte limit, so a search through the
   index skips a workspace as `too_large` exactly when a live scan does.
3. Any other file is read and parsed, and its row is written for the next
   search, with the fingerprint of the file the read opened, taken before its
   bytes were read. Broken and empty files get no row and are read every time.
4. Rows of workspaces that are no longer registered are never returned, and the
   search deletes them. After its scans the search hands every registered
   workspace, not only the chosen ones, to `forgetUnregistered`. It keeps the
   rows of a folder a registered path names, or that this search resolved a
   registered path to, and deletes the rest. It touches no folder, so a
   registered workspace on a hung mount cannot stall a search that did not
   choose it. A chosen workspace that is skipped, or found missing, keeps no
   rows.

A file that resolves anywhere but its listed path, which is a link or a folder
above it swapped for one, is always read and never stored, so a retargeted link
can never be answered by a row. As in the
[output summary index](./output-summary-index.md), no row is kept for a stat
whose mtime or ctime is less than two seconds old, with the clock read before
the stat. Rows store parsed summaries, so a change to how a definition parses
needs a new stored-form version, or upgraded users keep the old parse for every
unchanged file. `behavior_index_parse_version_rules_test.ts` pins a digest of
the parse code, its runtime imports, the read and alias checks that decide
whether a file is broken, and the locked versions of the libraries they use,
together with the version, so such a change fails until someone
either bumps the version or records that no summary can differ.

A failed index write never fails the search. When the index can't be opened,
the search runs the live scan. When an operation heals a corrupt file, the
source reopens the index once per search and writes every row the scan
checked, hits included, to the fresh file.

### Text matching with FTS5

The index has a contentless FTS5 table using the trigram tokenizer, joined to
the rows by rowid. Trigram matches substrings, which is what `matchBehavior`
does, for terms of three or more characters. Deno's `node:sqlite` ships SQLite
3.54.1 with FTS5 and the trigram tokenizer.

The table stores each field already lowercased by `toLowerCase`, and the
tokenizer runs with `case_sensitive 1`, so SQLite never folds case itself. Its
folding differs from `toLowerCase` in the fields too, not only in the query:
`toLowerCase` turns `İ` (U+0130) into `i` and a combining dot, so `matchBehavior`
finds the term `zzi` in `ZZİ`, and SQLite's folding does not. NUL is replaced
before the text is stored. `candidatesFor` is the index operation that returns
the narrowed rows. It answers every chosen workspace in one statement, so a
search runs one FTS5 match however many workspaces it covers.

FTS5 only narrows the candidates. `matchBehavior` runs over every candidate and
has the final say. So an index-backed search returns exactly what a live scan
returns. That holds only if FTS5's candidates always include every row
`matchBehavior` would accept:

- The FTS5 table covers exactly the fields that `matchBehavior`'s free text
  reads: id, name, type, description and tag values.
- A term FTS5 cannot answer faithfully is left out of the FTS5 expression. Only
  terms of three or more printable ASCII characters go to FTS5; shorter terms,
  and terms with any other character, are left out. FTS5 gets only the first
  16 characters of a term, since a row that holds a term holds its prefix. A
  repeated term, or one inside a term already sent, is dropped. At most eight
  terms go, longest first, within 48 characters in all. FTS5 reads a doclist
  for every trigram it is sent, across the whole index, so these caps limit
  how many doclists a query from a remote client can make it read. Each read
  still grows with the index, not with the query. `matchBehavior` checks
  every term in full. A query with no term FTS5 can answer reads every row of
  the chosen workspaces.
- The `type:`, `tag:` and `workspace:` filters never go to FTS5. `matchBehavior`
  applies them to the candidates. The row does not store the workspace name,
  and the service already skips a workspace whose name no `workspace:` filter
  allows.
- When the index cannot answer, `candidatesFor` says so instead of returning no
  rows, because no rows means that nothing matches.

The CLI search does not call `candidatesFor`. Every listed file needs a stat
against its row whatever the query, since a changed file may now match, so
narrowing would save only parsing the rows that do not match. The interactive
picker also always sends an empty query. `candidatesFor` is kept for phase 4's
host-level search.

Query text never reaches FTS5 as syntax. Each term is bound as a quoted FTS5
string with any inner quotes doubled. Terms are joined with `AND`, because
`matchBehavior` requires every term. So a query holding `"`, `OR`, `NEAR`, a
column name or `*` matches that text literally and never raises a syntax error.

If the FTS5 table can't be created when the index is built, the index keeps its
plain rows and matches with `matchBehavior` alone. The stored form records which
of the two it was built with, and that stays fixed for the life of the file, so
an open index never sees it change. A process that cannot use FTS5 treats a file
built with it as unavailable and searches live, since writing that file without
FTS5 would leave its text table missing rows.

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
and a fresh file is built. Opening reads only the header, the schema page and the
recorded mode, so it heals what those show: a file that is not a database, a
damaged header, or a missing table. Corruption deeper in the file is met by an operation, which
answers as a miss, closes the index and moves the file aside; the caller
reopens, and the open builds a fresh file. A file with an older stored-form
version is rebuilt. One with a newer version is left alone, so an older serve
and a newer CLI sharing the data dir never rebuild each other's index. Opening
reads the version before taking any lock or parsing the schema, so it sees a
newer file even while another process writes, or when that file's schema does
not parse in this version. An open index reads the version again at the start of
every read and write; if another swamp has changed it, the index closes and the
operation answers as a miss, so a long-running serve stops using a file a newer
version has rebuilt.

## Phases

1. The domain, the live scan and the CLI flags. Current-repo search moves onto
   `matchBehavior`. Measure on a realistic setup, around 20 repos with a few
   hundred definitions each, and set the scan limits from it.
2. `BehaviorIndex`, with its FTS5 table, behind the same port.
3. The start page's
   [Search behaviors](../surfaces/start.md#search-behaviors) tab searches
   through `start.behaviors.search` on the start socket. It is one user on
   their own machine searching their own registry, the same trust as
   `--all-workspaces`, so it checks no per-workspace access rules. Only
   `swamp start` serves it; see [swamp start](../surfaces/start.md#security).
4. A host-level `behavior.search` for serve and MCP. It checks each
   workspace's access rules before returning that workspace's results. This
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
  follow in its own change; see
  [cross-workspace workflow search](./cross-workspace-workflow-search.md).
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

- **A write the stat cannot see.** The index trusts mtime, size, ctime and inode.
  Deno reports ctime in whole seconds, so a same-size rewrite in place with its
  mtime set back, within the second of a stat, leaves the stat unchanged and an
  old row answers. A definition written in the last two seconds is read on every
  search until it ages, since no row is kept for a stat that recent.
- The index lives in the data dir and the registry in the config dir. Two
  config dirs sharing one data dir delete each other's rows as unregistered,
  which costs only parsing those files again.
- A workspace registered by a path whose real form differs, through a link,
  macOS's `/tmp` or a Windows drive letter in another case, keeps its rows only
  through searches that choose it, since only a scan resolves the path. A search that leaves it
  out deletes them, and the next search that includes it parses its files
  again. A gone folder that no search chooses keeps its rows, which are never
  returned.
- Managed-config workspaces are skipped. Reading a filesystem datastore's config
  folder from `.swamp.yaml`, without the resolver, could be added later behind
  the same port.
- Extension types have no method list. See [Method names](#method-names).
- `O_NOFOLLOW` guards only the last component, so a folder above a file swapped
  for a link between the resolve and the open is still followed. Closing it
  would need an open that refuses links in every component, which Deno does not
  offer.
- Windows keeps the stat-then-open sequence, because its `fs.constants` has no
  `O_NOFOLLOW`. That is safe from the FIFO stall only because Windows has no
  FIFOs.
- Healing is not coordinated across processes. When one process moves a corrupt
  index aside while another still holds a connection to it, that connection
  deletes the new file's `-wal` and `-shm` when it closes, and may move the new
  file aside when its next operation fails. The new file loses its cached rows,
  and the next open builds it again. Every row is still checked against its own
  key and the file's stat, so a search never returns a wrong summary. A
  cross-process lock around healing would prevent it, at a cost a cache does not
  justify.

## Where the code will live

| Layer          | Path                                                                                                                                                                           |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Domain         | `src/domain/models/`: `BehaviorQuery`, `BehaviorSummary`, `matchBehavior`, `WorkspaceBehaviorSource`                                                                           |
| Infrastructure | `DefinitionScanSource`, `parseDefinitionText`, `IndexedBehaviorSource`, `BehaviorIndex` (with `candidatesFor`) and its FTS5 translation (`behavior_index_text.ts`) in `src/infrastructure/persistence/` |
| Application    | `crossWorkspaceBehaviorSearch` in `src/libswamp/workspace/`                                                                                                                    |
| CLI            | `src/cli/commands/model_search.ts`, `src/presentation/renderers/model_search.tsx`                                                                                              |
| Serve          | `handleModelSearch` in `src/serve/handlers/model_handlers.ts`                                                                                                                  |
| Start page     | `start.behaviors.search` in `src/serve/start/start_server.ts`, its reply in `src/serve/start/start_behavior_search.ts`                                                         |
