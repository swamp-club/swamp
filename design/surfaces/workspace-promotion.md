---
audience: operator, maintainer
enables: [serve]
last-verified: 2026-12-02 @ 05115b5c4
---

# Workspace promotion

**Status:** Partly built. The digests, the diff, the plan, the vault-reference
rule and the local record are built in `src/domain/promotion/`, and the serve
adds `definition` to a reply that asks for it. `PromotionServer` and
`PromotionHost`, the ports to a serve, their adapter, and the collection of a
workspace's items (`src/libswamp/workspace/collect_promotion_items.ts`) are
built too. `swamp workspace promote` calls them, sends to a workspace that
exists (`src/libswamp/workspace/promotion_send.ts`,
`src/libswamp/workspace/promotion_pauses.ts`), and creates, starts and waits
for one that does not (`src/libswamp/workspace/promote.ts`). It builds on
[serve workspaces](./serve-workspaces.md), whose host, `workspace.*` requests
and sign-in exchange are built. [Execution plan](#execution-plan) lists the
work.

## An experimental gate

`swamp workspace promote` is registered only when
`SWAMP_EXPERIMENTAL_PROMOTION=1`. Any other value, or none, leaves it out of the
command tree and the help schema, hidden or not. Startup finds a promote by
walking that tree, so with the gate off it opens no workspace either.
`isPromotionEnabled` in `src/domain/promotion/promotion_gate.ts` is the only
reader of the variable, and `integration/workspace_promotion_gate_rules_test.ts`
holds each of these. The gate is removed when the feature is released, as
[serve federation](../enablers/serve-federation.md)'s was.

## Outcome

A person builds a workspace on their own machine, then sends its definitions to
a hosted workspace:

```
swamp workspace promote edge-dns --server https://serve.acme.internal
```

Promotion copies. The local workspace stays an ordinary workspace and works as
before. It remembers what it sent. A later promote sends only what changed, and
overwrites an item that changed on both sides only when told to. The server runs
the definitions with its own datastore, vaults and schedules.

Promotion is a client command. It sends the requests a person would send by hand
with `--server`, in order. The serve gains no request. Two of them gain
one flag and their replies one field, which [Digests](#digests) describes.

## What travels

| Item      | What is sent                                     | Matched by |
| --------- | ------------------------------------------------ | ---------- |
| Extension | Name and version of one pulled from the registry | Name       |
| Vault     | Type and name                                    | Name       |
| Behavior  | The definition                                   | Name       |
| Workflow  | The definition                                   | Name       |

A behavior is matched by name alone, since one name is held by one behavior
whatever its type. One whose type differs on the server is reported and never
sent, since an edit cannot change a type.

These do not travel:

- **Data, runs and outputs.** The hosted workspace starts with none.
- **Secret values in vaults.** The server's vaults are filled by the people who
  hold the secrets.
- **A behavior holding anything but a vault reference for a sensitive
  argument**, global or of a method, or a default for one. See
  [Sensitive arguments](#sensitive-arguments).
- **Schedule state.** Pauses and missed fires stay where they are. See
  [Schedules](#schedules).
- **Access records.** Grants, groups, tokens, integrations, delegations, workers
  and the policy release are control-plane behavior types
  (`src/domain/models/control_plane_types.ts`). The client never collects one.
- **Files beside the definitions.** `grants/`, `serve.yaml` trigger overrides
  and webhooks, trusted collectives and apps. They set who may act and what the
  serve trusts, so they are set up on the server by its admins.
- **Definitions swamp made itself**, under `.swamp/auto-definitions/`.

The first release takes a workspace whose extensions all come from the registry.
The client refuses a workspace with local extension code, and a pulled extension
that is not shown to match the lockfile's checksum of its files, and names them
(`src/libswamp/extensions/local_edits.ts`). An extension with no checksum to
compare, from an older lockfile entry or after a failed check, is refused too,
since the server pulls a fresh copy and a local edit would be lost. So is one
not pinned to an exact version, and one whose files are of another version than
the lockfile pins. Two behaviors, workflows or vaults of one name refuse the
workspace as well. Every refusal is found before any item is built.

Local extension code is a `.ts` file in the models, behaviors, vaults,
datastores, reports or webhooks dirs, a workflow file in the extension workflows
dir, or a mount in `.swamp-sources.yaml`. A workflow that comes with an
extension is not an item, since the extension brings it.

[Later](#later) says what local code needs.

### Vaults

A vault type has no way to mark a config field as a secret, so a vault's config
is not sent. A vault the server lacks is created by `vault.create` from its type
and name. A `local_encryption` vault therefore gets the server's own key source
(`src/libswamp/vaults/create.ts`). A vault whose type requires config cannot be
created this way. The diff reports it and the command to run on the server, and
the other items are still sent. A vault whose type is not loaded here counts as
one, since nothing shows that it needs no config. Its reason is that its type is
not loaded, which a pull fixes.

After a send the client reads the key names of each vault on both sides, the
server's with `vault.list-keys`, and reports the names the server lacks. An
existing vault is never edited.

A vault type that was renamed (`RENAMED_VAULT_TYPES` in
`src/domain/vaults/vault_types.ts`) is read as its new name on both sides,
before it is digested, compared or sent. A run reads it so too, and
`vault.create` refuses the old name. Otherwise a vault of type `aws` here and
`@swamp/aws-sm` there would be a conflict at every promote.

### Sensitive arguments

The save guard refuses a literal for a sensitive global argument only. A literal
for a sensitive method argument is stored in the definition, and `model.get`
masks it as it reads (`src/libswamp/models/get.ts`). A global can hold one too,
in a definition written before the guard or while its type was not loaded.

The rule for promotion is stricter than the guard's. A value of a sensitive
argument, global or of a method, passes only as a **vault reference**: the whole
string is one expression, and that expression is one `vault.get` call with two
constant arguments, each a quoted string or a bare name. An escape or a backtick
in an argument, parentheses around the call, whitespace around the expression
and a comment anywhere are not part of that form, which is read from the text,
since the parsed expression does not show a comment. Anything else present is
refused: a literal, a path such as `inputs.token` or `self.globalArguments.x`,
whose value the definition can hold itself, an expression that mixes a literal
with a reference, one that reads nothing, one that does not parse, or a string
with text around an expression. The guard's `isRuntimeExpressionOnly` accepts
some of these (`src/domain/models/sensitive_field_extractor.ts`), so the rule is
a new domain function and not that one. It also refuses a behavior whose type is
not loaded, and one with arguments for a method its type does not define, since
there is no schema to check them against. The types are the named workspace's
own, as it has loaded them, and collecting never installs one. A process loads
the types of the repo it started in, and another repo's type of the same name
may mark other arguments, so the collection is given the types and reads no
registry. An array passes when each element does. A non-empty object where the
schema marks the whole value is refused, since its keys are constants. An
expression in place of a union is checked against every member, since it can
resolve to any of them.

A run fills a method argument from the global of its name
(`src/domain/models/method_execution_service.ts`), so globals are checked
against every method's schema too, except a record's, which takes none. It
parses the globals first, so what that parse may do to a value counts:

- A global schema that may reshape its arguments at the root, through a
  transform, or an overwrite or catch on it or a wrapper, counts as a pipe into
  each method's, and an overwrite or catch there into the global schema itself.
  Where a pipe at the root may carry any argument into a sensitive field, every
  argument counts.
- A global whose own schema may carry a value under another key is judged as one
  value when its name reaches a sensitive field. That is a transform, or an
  overwrite or catch on anything but a scalar, or on a record's key.
- The parse may drop, fill or change what a stored value names a union member by,
  so no member of a method's union is ruled out for a global. None of the global
  schema's own is, for a global that a trim, coercion, catch or transform may
  change.
- A global schema this Zod cannot read counts as reshaping every argument.

An input's default is applied before the arguments are resolved
(`src/libswamp/models/run.ts`), and an input can supply the argument it shares a
name with. So an input named for a sensitive argument, or for an argument that
holds a sensitive field, may declare only `type`, `description`, `properties`,
`items`, `required` and `additionalProperties`, at every depth. A `default`, an
`enum` or any other keyword there is refused. A run reads inputs written without
`properties` as the declarations themselves, and so does the rule. Where a
record or a catchall holds sensitive values, every input name counts.

- **Sending.** The client does not send a behavior the rule refuses, and names
  the argument. Its other items are still sent.
- **Reading.** The serve applies the rule to the stored behavior before it adds
  `definition` to its reply, described in [Digests](#digests), and leaves the
  field out when the rule refuses. The field is the content of the item the rule
  checked, never a second read of the store. It adds it only for a caller who
  may also `write` the behavior, since a vault reference names a vault and key
  that `model.get` masks for a reader, and only a writer can promote over the
  item. So a type in `restricted-model-types` also needs the `admin` on `access:*`
  its edit needs, a control-plane record never has one, and a request of an app
  never does: its id starts with `app:`, which every apps broker sends and an app
  cannot choose. The decision is on the definition read, not on one read before
  it. The client reports an item without it as one it cannot compare and does
  not send it, with or without `--send`.

A hash of the definition is not sent instead. A caller could guess a short
secret from it. After a pull loads a type, running the promote again reads the
item.

A literal in a workflow's step inputs is part of the workflow's text. Neither
check looks at it, `workflow.get` shows it to a caller with `read` today, and it
travels.

## Digests

An item's digest is the SHA-256 of the canonical JSON of its data, without the
fields each machine keeps for itself:

| Item      | Digest covers                                 |
| --------- | --------------------------------------------- |
| Behavior  | The definition without `id` and `typeVersion` |
| Workflow  | The definition without `id`                   |
| Vault     | Type and name                                 |
| Extension | Name and version                              |

Data here means the item parsed through its domain schema, with a behavior's
`type` normalized as a save stores it, a renamed vault type as its new name,
`undefined` keys dropped, schema defaults filled in and keys sorted. A
definition that omits `type`, or a default, then has the digest of the one that
spells it out. The client computes every digest, the server's too, from the same
rule. It reads a vault's type from `vault.search` and the extensions from
`extension.list`. `vault.list-keys` gives the type too, and lists keys, so it
fails while a vault has no credentials. For a behavior or a workflow it needs
the stored definition whole, and `model.get` and `workflow.get` leave fields out
today, among them a behavior's `inputs` and `checks` and a workflow's
`concurrency` and `vaults` (`src/libswamp/models/get.ts`,
`src/libswamp/workflows/get.ts`). Both replies gain a `definition` field that holds it, when the request asks. `model.get`
leaves it out for a behavior [the check](#sensitive-arguments) refuses. Asked,
`workflow.get` always adds it, except for an app. The fields it adds to a
workflow, such as `concurrency` and `vaults`, name no value the reply masks,
since the reply masks nothing. A reader who asks newly sees its vaults, data
output vault names, guards, `forEach` expressions and placement. These are the
only changes to the serve.

A request asks for the field with `withDefinition` in its payload. One that does
not gets the reply it got before, so nothing that passes a reply on changes. An
older serve ignores the flag, and the client reports the item as one it cannot
compare.

| Place                                     | What it does with `definition`                                                   |
| ----------------------------------------- | -------------------------------------------------------------------------------- |
| CLI `get`, lock release, search preview   | Never ask for it, with or without `--server`                                     |
| Dashboard views, open tabs of older ones  | Never ask for it. The behavior page reads a string of the same name              |
| The local dashboard's read-only child     | Forwards what the page sends, which does not ask                                 |
| Apps broker                               | Drops `withDefinition`, and the serve gives none to an app's request             |
| MCP `workflow_get`                        | Never asks for it. MCP has no `model.get`                                        |
| A v3 team's follower                      | The same handler, so the same decision                                           |
| `/api/v1/request`                         | Takes neither request                                                            |
| A delegated integration token             | Its ceiling covers no behavior, so `model.get` is refused. A `workflow.get` it may read, and asks with, has one |

Neither existing hash fits. `Definition.computeHash` covers `id` and leaves out
`type` and `description`, and the workflow fingerprint covers only the name,
jobs, inputs, concurrency and trigger (`src/domain/definitions/definition.ts`,
`src/domain/workflows/workflow_fingerprint.ts`).

Running a behavior whose type has an upgrade chain saves the upgraded arguments
and `typeVersion` back to the definition
(`src/domain/models/method_execution_service.ts`). Leaving out `typeVersion`
hides only the version stamp. Upgraded arguments differ, so the item then reads
as changed on the server, which it is.

A workflow step may name a behavior or another workflow by its id. An id means
nothing on the other machine, so before digesting or sending, the client
replaces a literal id of a local item with that item's name. An id of a workflow
that comes with an extension becomes its name too, as it does on the server. It
refuses the workflow when an id does not resolve to one of these. An id computed
by an expression is sent as written, and the diff warns. An id in a workflow
read from the server is resolved against the server's items in the same way.

## The diff

The client compares three digests per item: the workspace's (L), the one last
sent (S) and the server's (R). A missing digest is written as –. The first row
that applies decides. Two missing digests are equal, so an item removed on both
sides reads as in sync, and setting S to L removes it from the record.

| Case                  | State          | What happens                         |
| --------------------- | -------------- | ------------------------------------ |
| L equals R            | In sync        | S is set to L, whatever it was       |
| L is – and S is –     | Server's own   | Ignored: it was never sent from here |
| S is – and R is –     | New            | Sent                                 |
| L is –                | Removed here   | Reported. Removals are not sent      |
| R is – and L equals S | Removed there  | Reported, sent only with `--send`    |
| L equals S            | Server changed | Reported, not sent                   |
| R equals S            | Changed        | Sent                                 |
| Anything else         | Conflict       | Reported, sent only with `--send`    |

**Whether an item exists** is decided by a listing and never by a failed read,
since `model.get` answers an unknown item and a failed one with the same code.
The listings are `model.search`, `workflow.search`, `vault.search` and
`extension.list`. An item is missing (R is –) only when its
listing succeeds without it. A listing that fails stops the promote, and the
error says which and, when it was denied, the grant that lists it. An item a
listing names whose read fails is reported as one the client cannot compare, and
is not sent. A listing leaves out what the caller may not read, so an item the
caller cannot see looks missing. Sending it starts with a create, which refuses
a name that is taken, so the item is never overwritten. The promote stops there
and says so.

The client compares only the items in L or S, so it ignores the server's own. An
item the server returns without its definition is reported and not sent, since
the client cannot tell what it would overwrite.

`--send <item>` sends the workspace's version of a conflict or of an item
removed there, and S becomes L. Without it the item is reported at every promote
until the two sides agree. Every `--send` is sent or refused with its reason,
and a refused one stops the promote before anything is sent. One is refused for
an item that is neither a conflict nor removed there, for a key that is not in
the workspace or the record, and for an item that is blocked:

- an existing vault, or a vault whose type needs config;
- a new vault, or a behavior, whose type is not loaded here;
- a behavior whose type differs on the server, or one [the
  rule](#sensitive-arguments) refuses;
- an extension whose server version is newer, or whose versions cannot be
  compared;
- a workflow with a step id that does not resolve;
- a new item whose name the server's create would refuse, by the rules of
  `definitionNameViolation`, `workflowNameViolation` and `isValidVaultName`
  (`src/domain/promotion/server_name_rule.ts`). The local workspace may hold
  such a name, and an edit of an item the server already has checks none. The
  diff gives the rule, and another hold of the same item is shown first;
- an item that cannot be compared with the server's.

A blocked item is not sent without `--send` either, and the diff shows the block
in place of a conflict or a removal there. An extension is sent only when its
version here is newer than the server's, or the server lacks it. A person who
means to downgrade pulls the version on the server. Versions compare as CalVer.
Two that differ and rank the same, or one that is not a CalVer, cannot be
compared. The local item is never rewritten, since pulling definitions back is
not in this design.

An item is **a change that could not be sent** when it is in the workspace, is
not in sync, is not sent, and is not what was last sent. One whose own digest is
not known counts too. The rule is on the local change and not on the reason: a
type that differs, an existing vault and a newer server version count like a
conflict. An item unchanged here since the last send never counts, even one that
cannot be compared or is blocked, since nothing of the user's waits to be sent.
A promote that leaves such a change exits 1.

The decisions for all items are the **plan**. Two plans are equal only when
their digests are, so a conflict whose server side changed again is a different
plan. An item that is the server's own is in no plan.

## Sending

The client sends in this order, since each kind may need the one before:

| Item      | New                                                      | Changed              |
| --------- | -------------------------------------------------------- | -------------------- |
| Extension | `extension.pull` of `name@version`                       | The same, newer only |
| Vault     | `vault.create` with its type and name                    | Never                |
| Behavior  | `model.create` with its type and name, then `model.edit` | `model.edit`         |
| Workflow  | `workflow.create` with its name, then `workflow.edit`    | `workflow.edit`      |

Extensions are sent dependencies first, and the members of a cycle by name.
`extension.pull` installs the latest version of a dependency the server lacks,
so a dependency sent first keeps the version pinned here. Each pull sends the
lockfile entry's channel. `extension.pull` refuses files that exist, even of the
same version (`src/libswamp/extensions/pull.ts`), so the client reads
`extension.list` before every pull and after the last one. One a pull already
installed at the version pinned here is not pulled again, one installed older is
upgraded, and one installed newer is left and reported, since an extension is
never downgraded. An upgrade sends `force`, so it replaces the server's copy,
edits and skill files in the way included, and the diff says which would be
replaced. Until the first pull of a promote, a version on the server that is not
the planned one stops it.

An edit carries the whole definition. It keeps the id the server gave the item,
whatever the content says (`src/libswamp/models/edit.ts`,
`src/libswamp/workflows/edit.ts`). So ids differ between the two machines, and
nothing here depends on one. A behavior's `typeVersion` is sent with it and
replaces the server's, and one that records none leaves the server with none.
The arguments and the version they were written for then stay together, so the
upgrade chain starts in the right place. A difference in `typeVersion` alone is
not a change, since the digest leaves it out, and is not sent.

Each edit lists the kind again, reads the item and stops when its digest is not
the planned one, so a server change made after the plan is not overwritten. A
workflow's step ids are resolved against that listing, since this promote may
have made what a step names. An edit made between that read and the write is
overwritten, as [Limits](#limits) says.

A new behavior or workflow is created by name and then edited, since a create
takes no definition. Between the two the client reads the item the create made
and records its digest as last sent. A promote that stops there finds the item
unchanged on the server next time and sends the edit. One that stops after the
create and before its digest is recorded finds an item it has no record of. That
is a conflict, and `--send` finishes it.

The client shows the diff and, without `--yes`, asks, with the connection
closed while it waits. With nothing to send it asks nothing. Then it compares
the local copy with the datastore again, collects the workspace again and reads
the server's items again, in that order, and stops if the plan is not the one it
drew. Two equal collections around a clean comparison show that what is sent is
what the datastore holds, and an edit made while the person decides stops the
send. What is sent comes from the second collection. `--yes` reads again too.

The record is started only then: with `--existing` and no usable record, with a
record of another repo, or with a `--name` that is not the record's. Starting
carries the pending pauses of the record it replaces into the new one, in the
same write, when both name the same server workspace, as a record of another
repo does when the workspace was made again. The promote then settles them on
its open connection. A replaced record of another server workspace hands on
none, since this connection cannot reach its schedules. For a record of this
repo that is refused before the plan, as [the command](#the-command) says; a
record of another repo shows its pauses only once it is replaced. Its pending pauses are
named at once, with that server workspace and the command that lists its
schedules, and the promote exits 1, since a schedule may be running and nothing
records it any more. S is set for each item in sync, and dropped for one gone on
both sides.

A refused or failed request stops the promote. A write is never retried. The
outcome names the item, the step and the serve's reason, lists what was sent,
and says when the write may have been done all the same: an error does not show
that it was not. Items already sent stay sent. Running the promote again
finishes it, apart from the conflict above: an item already written equals the
workspace's, so the diff says in sync. The record is written after each item,
and a record that cannot be written stops the promote as a request does.

### Schedules

A workflow that had no schedule on the server and arrives with one would fire
before anyone has filled the server's vaults. So after an edit that adds a
schedule, the client pauses it with `workflow.schedule.pause` and a reason that
names the promotion. That covers a new workflow with a schedule and a change
that adds one. The user resumes it with `swamp workflow schedule resume` when
the server is ready.

The pause cannot come first, since `workflow.schedule.pause` refuses a workflow
with no schedule (`src/libswamp/workflows/schedule.ts`). So the client writes a
pending pause, with the server's id of the workflow, to the record before the
edit, and removes it once the pause succeeds. When the pause is refused or
fails, the promote stops and says the schedule is running. The next promote
settles each pending pause before anything else, before the diff is shown and
even when it says in sync, since it finishes a send already confirmed and only
pauses. Only the pauses of the server workspace the record names are settled,
and a record this promote replaces hands its pauses on as
[the record start](#sending) describes.
It finds the workflow in `workflow.search` by the server's id. One listed under
the name with another id is a workflow deleted and made again, and the pause is
dropped. One not listed is kept and reported, since a listing hides a workflow
the caller may not read. Then it reads the stored trigger with `workflow.get`,
which needs no step of the workflow to resolve. It decides on that and not on
`workflow.schedule.list`, which lists the schedules the serve has loaded. Those
lag an edit and merge in `serve.yaml` overrides
(`src/libswamp/workflows/schedule.ts`). With no stored schedule the pause is
dropped. Otherwise `workflow.schedule.list` says only whether it is paused, and
the client pauses it if not. A refused read keeps the pause and reports it. A
pause that fails stops the promote, and so does one the serve says it made on
another workflow, since the serve looks a name up before an id. The pending
pause stays in both cases. `--drop-pause <workflow>` drops one by hand, before
any request. This covers a client that dies or loses its connection between the
edit and the pause.

A schedule that changes from one expression to another is not paused. The client
does not read the server's `serve.yaml`, so a workflow that only a trigger
override schedules is not paused either.

### Loading pulled types

A serve without `hot-reload` does not load a type it just pulled. The
provisioner does not set `hot-reload`, and the host passes no such flag.
Reproduced on a plain `swamp serve` at 09071f0a8, with no trusted collectives in
the repo:

- `swamp extension pull --server` succeeds and warns that the serve did not
  reload. `swamp behavior create` of the pulled type then fails with
  `Unknown behavior type`.
- `swamp serve reload --server` loads it, with no `hot-reload`.

The reply to `extension.pull` says whether the serve reloaded. When it did not,
the client sends `serve.reload` after its last pull. A pulled extension's digest
is recorded only after that, so a promote that stopped between a pull and its
reload leaves one in sync with no S. Under a record that was already there, the
next promote takes that as a reload owed, and sends `serve.reload` before it
creates or edits anything, even when it has nothing else to send. The extension
is recorded only once a reload of a promote has landed. A refused owed reload
is reported, the promote goes on with the rest, and it exits 1; the next promote
asks again. A reload an admin ran by hand cannot be seen, so the debt clears at
the first promote by someone who may reload. That request also applies
an edit of `serve.yaml` that waits on the host, as the same command run by hand
does, so a diff with an extension to pull says a reload may follow. A caller
without the grant for it is told the command an admin runs. The promote stops
there with the extensions pulled, and carries on when run again after the
reload.

## The local record

`<config dir>/promotions.json`, schema-versioned, mode 0600, written atomically
under its own lock and never rewritten when it cannot be read. A file from a
later schema version, or holding a key this version does not know, is
unreadable and not empty, since the next write would drop what it does not know.
So a new key needs a new schema version. It is a file of its own because the
schema of `workspaces.json` drops keys it does not know, so an older swamp that
rewrites that file would lose the link
(`src/infrastructure/persistence/workspace_registry_file_repository.ts`).

A record is keyed by workspace name and server address. It holds:

- the local repoId, since a name can be removed and used for another repo;
- the name on the server;
- the digest last sent, per item;
- the pending pauses, described in [Schedules](#schedules);
- whether the server has confirmed the create of a workspace this record was
  started for (`createPending`). The file is written as schema version 2 only
  while a record holds a pending create, and as version 1 otherwise, so an
  older Swamp still reads it; a file of version 1 reads as one without it.

One workspace may be promoted to several servers, each with its own record.

The repoId is the marker's with its expression resolved, as datastore resolution
resolves it. An expression that gives anything but a UUID is refused, and a
literal is used as written. Two repos whose markers hold one literal, as a copied
marker does, are one repo here.

A record whose local repoId is not the workspace's is not used. The user is
told, and the next promote compares with no S. An item that differs on both
sides is then a conflict, never overwritten.

A pending pause is kept one per workflow. Settling removes it only when its
server id is the one that was read, so a pause another promote recorded since
under a new id stays. `--drop-pause` removes it by name, whatever the id.

A promote that creates the server workspace starts its record empty, after the
person says yes and before `workspace.create`. Starting
replaces the record of that workspace and server and returns it. A create the
server refuses puts the replaced record back, while the started one is still as
the start left it: nothing sent and the same pending pauses. The new record
takes the old one's pending pauses when both name the same server workspace, and
the client reports those of another server workspace as lost. A server workspace that someone
else deleted and created again holds none of the items sent, so each reads as
removed there and is sent only with `--send`.

## The first promote

`--name` gives the name on the server. It defaults to the name in the record,
and to the workspace's name when there is no usable record. A name that differs
from the record's needs `--existing` and is compared with no S, since nothing
was sent to it. A repo whose marker has no repoId has no usable record.

`--server` is the host's address, and a workspace's is refused. It is normalized
once, and that one form keys the record, finds the tokens and gives the
workspace's address as `<host>/w/<name>`, never one a serve answers. The path of
the address `workspace.get` answers must be the path of that one. A root answers
requests on any path, and a path under it that names no workspace reaches the
root's own serve, so a stray path would compare with the root workspace. Only
the path is compared, since a host may be reached by another name.

The local workspace is collected, and refused, before any request. Then
`workspace.get` comes first: a workspace in no usable record is `already_exists`
without `--existing` before its state is looked at, and one reached with
`--existing` that is not ready stops with the command to run. A promote starts
only a workspace it created or one in a usable record.

1. **Sign in.** The client uses the stored sign-in to the host's address, by the
   rules of [serve workspaces](./serve-workspaces.md#sign-in).
2. **Look.** `workspace.get` on the root. A name that does not exist is planned
   against an empty server, shown, and asked about; the dry run stops there and
   creates nothing. A name that exists and is in no record is refused as
   `already_exists` unless `--existing` says it is the user's. With
   `--existing` there is no S, so a difference is a conflict. `--existing` on a
   name that does not exist creates it. Before it asks, a dry run included, the
   command checks that something here can sign in to the workspace it would
   create or start: a token for the workspace's own address, or a host sign-in
   it can exchange. A host token from `SWAMP_SERVER_TOKEN` is never exchanged,
   so an admin signed in only that way is refused with
   `workspace_sign_in_required` and the sign-in to run, before the server is
   changed. A host whose `/auth/info` names no `token` or `oauth` mode, or that
   does not answer, is left to the send.
3. **Record.** Once the person says yes to the plan and the create, the record
   is started empty, its create pending. A workspace that is gone from the
   server while a usable record names it is created again under a new record;
   the old record's pending pauses are carried, and settled after the send.
4. **Create.** `workspace.create` on the root. It needs `write` on
   `workspace:<name>`. Its reply confirms the create in the record. A refusal
   puts the replaced record back, except `already_exists` when the replaced
   record names that workspace: the name is then another's, so the record is
   removed, and the next run needs `--existing` and starts nothing. A create whose reply was lost keeps the record
   pending: the next run creates the workspace if the server has none, and
   otherwise refuses it as `already_exists` without `--existing`, since another
   user may have created the name in between.
5. **Resume.** `workspace.resume` on the root, which needs `admin`. A caller
   with `read` and `write` and no `admin` stops here with
   `workspace_not_started`. The message names the command an admin runs, and the
   record is kept, so the same command carries on after the admin has run it.
   Starting a workspace runs its code as the host's user, so `write` alone does
   not start one. A workspace in the record that is suspended is started the
   same way once the person says yes to starting it, since its serve must run
   before the plan can be drawn; `--yes` answers, and a no sends nothing and
   exits 0. A dry run starts nothing, and says that a promote would; it waits
   for a workspace in the record that is already starting, as a promote would,
   since a wait only reads.
6. **Wait** until `workspace.get` reports ready, polled each second within 180
   s, longer than the host's own ready timeout and rescan, so the host reports
   ready or failed first. Starting, restarting and no state yet keep waiting.
   `failed`, a workspace being removed or suspended, and the deadline stop the
   wait with the state and the command to see it, as `workspace_not_ready`. A
   `failed` that this promote's own resume just cleared keeps waiting until the
   host reports another state, since the host reports it until it rescans.
7. **Exchange** the host sign-in for a workspace token, by the existing rules.
8. **Diff, then send.** The plan is drawn again from the live server and must
   equal the one asked about.

The record is written before step 4, so a promote that stops anywhere continues
from what the server reports, and needs `--existing` only after a create whose
reply it never saw. Each step asks the server first: an existing
workspace in the record is not created again, a running one is not resumed.

A host on the user's own machine shares the workspace registry, so a workspace
cannot be promoted there under its own name: the host serves it in place as a
repo its user registered. When `--server` is a loopback address or the machine's
own name and `workspace.get` answers `owner: operator` for the workspace's own
name, the client refuses with `same_machine_host`, whatever `--existing` says,
and asks for a `--name`.

## Authorization

No new action and no new resource kind. Each request is authorized as it is
today. The one new check is on the content of a `model.get` reply, not on who
may call it: [Sensitive arguments](#sensitive-arguments) leaves `definition`
out, for a caller without `write` too.

| Part                      | Request                                                                                                            | Where     | Grant                                                                                                                                                                                                    |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------ | --------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Create the workspace      | `workspace.create`                                                                                                 | Root      | `write` on `workspace:<name>`, and `read` to look first                                                                                                                                                  |
| Start it                  | `workspace.resume`                                                                                                 | Root      | `admin` on `workspace:<name>`                                                                                                                                                                            |
| Look at it                | `workspace.get`                                                                                                    | Root      | `read` on `workspace:<name>`                                                                                                                                                                             |
| Read the server's items   | `model.get`, `workflow.get`, `extension.list`, and the `model`, `workflow` and `vault` searches; `vault.list-keys` after a send | Workspace | `read` on the item, and `write` as well for a behavior's `definition`; `read` on the behavior kind for the extensions                                                                                    |
| New or changed behavior   | `model.create`, `model.edit`                                                                                       | Workspace | `write` on the behavior, `tag` where its tags change, and what `authorizeExpressionReferences` checks for every expression the edit adds. A type in `restricted-model-types` needs `admin` on `access:*` |
| New or changed workflow   | `workflow.create`, `workflow.edit`                                                                                 | Workspace | `write` on the workflow, `tag` where its tags change, and what `authorizeWorkflowEdit` checks for every step and expression                                                                              |
| Vault created             | `vault.create`                                                                                                     | Workspace | `write` on the vault                                                                                                                                                                                     |
| Extension pulled          | `extension.pull`                                                                                                   | Workspace | `admin` on the behavior kind                                                                                                                                                                             |
| Types loaded after a pull | `serve.reload`                                                                                                     | Workspace | `admin` on `access:*`                                                                                                                                                                                    |
| Schedule paused           | `workflow.schedule.pause`                                                                                          | Workspace | `write` on the workflow                                                                                                                                                                                  |
| Pending pause settled     | `workflow.search`, `workflow.get`, `workflow.schedule.list`, then `workflow.schedule.pause`                        | Workspace | `read` on the workflow, and `write` to pause it                                                                                                                                                          |

A new item is created with no tags and then edited, so its tags are authorized
as `tag`, and every step and expression of a new workflow is one the caller
adds.

Restricted commands, the ceiling of an integration or a delegation, an edit's
second check as it saves and the audit record all apply as they do to the same
request sent by hand. On a v3 team a follower forwards each write to its leader
as it does today.

`workspace:<name>` grants are read by the root only. A grant naming `workspace`
on a workspace's own serve is accepted and never checked, so the right to update
is decided on the definitions themselves.

A caller with `write` but no `admin` can promote definitions and not extensions.
The expressions and workflow steps are checked too, so one without the vault
grants may be refused a `vault.get`. `extension.pull` asks `admin` because
pulled code runs as the serve's user. For the same reason, sending local
extension code will need `admin` when it is built.

## Decisions

| Question                                            | Decision                                                                                                                                                                                 |
| --------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Own datastore or a prefix of one                    | Its own, as a hosted workspace has today                                                                                                                                                 |
| One new request or the existing ones                | The existing ones. Every rule of theirs then holds without being written again. The send is not one commit, and a promote that stops part way is run again                               |
| `write` or a new `promote` action for updates       | `write` on the definitions, as editing on the server is                                                                                                                                  |
| Who creates and who owns                            | `write` on the root's `workspace:<name>` creates; the creator is its first admin                                                                                                         |
| Do ids agree on the two machines                    | No. Items are matched by name, and the server gives each its own id                                                                                                                      |
| Two people updating one server workspace            | Allowed. Each sees the other's send as a server change or a conflict at their next promote, except for an edit between one's read of an item and its write, which is overwritten          |
| Are removals sent                                   | No, in the first release. Removing a behavior today removes its outputs, and live data blocks it without `--force`, so a removal would take the server's data. The diff reports removals |
| More than one server per workspace                  | Yes, one record each                                                                                                                                                                     |
| Keeping runs apart on a shared datastore            | Not in the first release. Each workspace has its own                                                                                                                                     |
| How a hosted serve loads a just-pulled type         | The client sends `serve.reload` when the pull did not reload                                                                                                                             |
| May `write` alone start a workspace its holder made | No. `admin` on the root                                                                                                                                                                  |
| May `write` without `admin` send extension code     | No. `admin`, as `extension.pull`                                                                                                                                                         |
| A gate or a long-lived branch while it is built     | An experimental env gate. Every merge to main ships, and nobody can reach a half-built promote                                                                                           |

The concept mock shows "the server keeps the old version in its history". That
is not true by default, and no command reads an old version. This design does
not promise it.

## The command

`swamp workspace promote <workspace> --server <host address>` with `--name`,
`--existing`, `--dry-run`, `--send <item>` and `--drop-pause <workflow>`, log
and json output. `--dry-run` shows the diff and sends nothing. Without it the
command shows the diff and asks before it writes, a create included, and before
it starts a suspended workspace in the record, and `--yes` answers. Progress through create, resume and the wait is one line each in log
mode; the json reply carries `creates`, `created` and `resumed`.

The command opens one connection to the host and one to the workspace's serve,
and sends its requests over them one at a time, since a serve limits upgrades
per address.

A command's extensions load from the repo it runs in. For this command they load
from the folder the registry names for the workspace
(`src/cli/startup_repo.ts`), so the workspace's own types judge its arguments.
Startup finds the name with the command's own option definitions. A workspace it
cannot use loads nothing, and never the current repo's types. The command then
checks that it started in the folder the registry names. Nothing is installed:
no auto-resolver is set.

The workspace's items come from its own marker alone. A command in a v3 checkout
takes a serve that `SWAMP_SERVE_URL` or `SWAMP_SERVER_URL` names as its
datastore's upstream. This one does not, since the variables also pair a host
with its token and would give the items of that serve's repo. The variables that
set a repo's datastore or its extension and workflow dirs refuse the command
before anything is opened, since they were set for another repo, and opening a
datastore rewrites the workspace's materialized config.

A workspace with managed config on a remote that cannot be reached stops the
command, and so does a v2 datastore with no config tier here, since an unmounted
one looks the same as an empty one. Otherwise every item would read as gone. The
remote is asked for one file with `fetchContent`, which touches nothing. It is
never pulled, since a pull replaces a local edit that was not published, and the
provider's verifier is not used, since one may write a probe object. A provider
without `fetchContent` is not asked, and the command says so.

Each local file the collection reads (behaviors, workflows, vaults and the
lockfile) is then compared byte for byte with the datastore's, through
`fetchContent`, a few at a time and under one deadline
(`src/cli/local_copy_comparison.ts`). A file that differs or that the datastore
lacks is named. One that is behind and one that was never published cannot be
told apart, so neither a pull nor a push is called the safe way out. A push may
not send a file edited by hand, which the message says. A read that fails stops
the command at once. A v3 workspace's copy catches up on any read, and config
kept outside the datastore has nothing to compare with.

A file startup reads that cannot be read stops it too, with an error that quotes
none of it.

A send is refused before any request when the workspace's marker has no repoId,
since nothing it sends could be recorded, and when a local file differs from
its datastore or the datastore lacks it, since the send would publish it. A
copy that could not be compared is said to be so and sent. `--json`, or a stdin
that is not a terminal, without `--yes` or `--dry-run` is refused before any
request, and `--dry-run` goes with neither `--yes` nor `--drop-pause`. A
`--name` other than the record's is refused before any request while the record
holds pending pauses (`pauses_pending_elsewhere`), since starting the new record
would forget schedules that may be running in the server workspace it names. A
promote with `--name` of that workspace pauses them, and `--drop-pause` drops
them.

A promote exits 1 when it stops (after a create that the caller may not
start, too), when a `--send` is refused, and when a change
of the workspace is left unsent: a conflict, a block, an item not loaded, or an
extension a pull left newer there. It exits 1 too when a replaced record held
pending pauses for another server workspace, or when an owed reload was
refused. It exits 0 when everything was sent or in
sync, when only notices remain (removed here, removed there, changed on the
server), and when the person asked said no. A dry run exits 0 when it
completes, whatever it found, unless a `--send` is refused. It
changes no item and no record, and pulls no v2 datastore. A v3 workspace's local
copy catches up, as on any read. Signing in can save a workspace token, and loading types can write caches under the workspace's
`.swamp`.

`swamp workspace promote` with a workspace already in the record updates it.
"Update on server" on the start page is the same command.

## Domain model

| Concept                     | Building block      | Notes                                                                                            |
| --------------------------- | ------------------- | ------------------------------------------------------------------------------------------------ |
| `PromotionItem`             | Value object        | Kind, name and content                                                                           |
| `ItemDigest`                | Value object        | Equal by value; made from an item's data without the fields above                                |
| `PromotionDiff`             | Domain service      | Three digest sets to one state per item; pure                                                    |
| `promotionTarget`           | Domain service      | The workspace's name, `--name` and the record to the server name, whether `--existing` is needed and what was last sent; pure |
| `PromotionPlan`             | Value object        | Drawn from the states, what is known of each side and the `--send` keys; one decision per item; equal by value |
| `VaultReferenceRule`        | Domain service      | A behavior and its type's schemas to the refused argument and input paths; pure                  |
| `PromotionRecord`           | Aggregate root      | A workspace and a server address; last-sent digests and pending pauses; using a record from another repo is refused |
| `PromotionRecordRepository` | Repository          | Over `promotions.json`; `abandon` puts back what a start replaced while the start is untouched   |
| `PromotionServer`           | Port                | One method per request sent to the workspace's serve; a read is checked to be of the item asked for, and one that cannot be compared has a fixed reason |
| `PromotionHost`             | Port                | `workspace.get`, `workspace.create` and `workspace.resume` on the root |
| Promote                     | Application service | Builds the items, draws the diff, sends the requests, writes the record                          |

Tests, as the ddd skill maps them:

- Property tests for `ItemDigest` (key order, ignored fields and round trip
  change nothing, any other field change does), `PromotionDiff` (every state
  combination, a send followed by the diff is in sync), `PromotionPlan` (every
  state combination, every `--send` key is sent or refused, a send followed by a
  plan is in sync, equality sees a changed digest, dependencies precede
  dependents) and `PromotionRecord` (the invariants hold over random commands).
- An integration test of the record repository beside an unknown later schema
  version and a concurrent writer.
- An integration test of promote against a serve on a temp repo: a new and a
  changed item of each kind, a stop between a create and its edit that the next
  run finishes, a stop between a create and its recorded digest that is a
  conflict, a stop between an edit and its pause that the next run pauses, a
  refused edit, the pause after an edit that adds a schedule, a pending pause
  for a workflow the caller may not read, a behavior with a literal in a
  sensitive method argument on either side, a listing that fails, an item a
  listing names whose read fails, `--send` on each refused kind, a local
  `typeVersion` replacing the server's, and the reload after a pull.
- A property test of the vault-reference rule: no accepted behavior holds a
  constant in a sensitive argument outside a `vault.get` argument, or in an
  input named for one. Cases: a mixed literal and reference, an expression that
  does not parse, text around an expression, a path to an input with a default,
  an input default or enum, nested too, named for a sensitive argument,
  `self.globalArguments`, and a method the type does not define.
- The reply schemas and access suites of `model.get` and `workflow.get`, for the
  `definition` field, including that a refused value, global or of a method, in
  a record, an array and a scalar, is never in a `definition`, and that a caller
  without `write` gets none.
- Journeys that spawn the binary belong in `swamp-uat`.

## Execution plan

Each item is one lab issue and one PR. Each leaves `main` working.

1. **Item digests and the diff.** `ItemDigest`, `PromotionItem` and
   `PromotionDiff` in `src/domain/promotion/`. No I/O. Done when the property
   tests pass.
2. **The record.** `PromotionRecord` and `promotions.json`. Done when the
   integration test passes and the record survives an older swamp rewriting
   `workspaces.json`. After 1.
3. **The vault-reference rule.** `VaultReferenceRule` in
   `src/domain/promotion/`. No I/O, and nothing calls it yet. Done when its
   tests pass and a refusal names paths only.
4. **The `definition` field** in the replies of `model.get` and `workflow.get`.
   Done when a caller with `read` and `write` gets back what an edit saved, no
   reply's `definition` holds a value the rule refuses, is given without
   `write`, or is of a type that is not loaded, and a caller without `read` gets
   nothing more than today. After 3.
5. **The plan** (swamp-club#5287). `PromotionPlan` in `src/domain/promotion/`.
   No I/O, and nothing calls it yet. Done when its property tests pass. After 1.
6. **The server port** (swamp-club#5288). The requests promote sends, over one
   connection. Nothing calls it yet. After 4.
7. **The collection** (swamp-club#5289). The items of a local workspace, and the
   workspaces that are refused. Read only, and nothing calls it yet. After 3.
8. **`swamp workspace promote --dry-run`** (swamp-club#5290), for a workspace
   that exists. Hidden, and it refuses without `--dry-run`. Done when it shows
   each state and sends no request that writes an item. After 2, 5, 6 and 7.
9. **The local copy** (swamp-club#5309). The repoId is resolved, and the dry run
   names each local file that differs from the datastore. Read only. Done when no
   two repos share a record through an expression. After 8.
10. **`swamp workspace promote`, sending** (swamp-club#5275), to a workspace that
    exists, with conflicts sent by `--send`. Done when a second promote sends
    only what changed and a promote stopped part way finishes when run again,
    with `--send` only for a create stopped before its digest is recorded. After
    9. Built.
11. **The first promote** (swamp-club#5276). Create, resume, wait and continue.
    Done when a promote stopped at each step finishes when run again, and a
    caller without `admin` stops after create with the command to run. After 10.
    Built.
12. **Documentation** (swamp-club#5277). The manual page for `workspace promote`
    and the pointers in `design/`. After 11.

## Later

- **One request for a whole send.** It would check every item before it writes
  any, commit them together on a v3 datastore and refuse an item that changed
  since the caller read it. It needs the checks of the create and edit handlers
  in a place both can call.
- **A pause ahead of its schedule**, so that no fire can fall between an edit
  and its pause.
- **Local extension upload.** Needs a package format for a workspace's own code,
  a safety scan and `admin`, as it runs as the host's user in one trust domain
  shared by every workspace.
- **Definition-only removal.** A delete that keeps a behavior's data and
  outputs, with its own rules for what still reads them.
- **The start page.** A page over the same command and the same record. It
  checks the server's grants again before a send.
- **A shared remote datastore.** A way to keep runs of the laptop and the serve
  apart, such as a namespace per writer.
- **A shared worker pool.** See [Later](./serve-workspaces.md#later) in serve
  workspaces.
- **Request access.** A way to ask a workspace's admins for a grant, and who is
  told.
- **Ownership transfer.** Changing a workspace's admins from the client. Today
  an operator edits `serve.yaml` on the host.
- **Pulling a server change back.** The diff reports one and the user edits by
  hand.

## Limits

- A definition is compared and sent as its data. A comment in the YAML is not
  data, so it does not travel, and a change to one is not a change.
- A send is many requests, not one commit. One that stops part way leaves the
  earlier items written.
- An edit made on the server between the client's last read and its write is
  overwritten, as the first of two edits is today.
- A fire that falls due between an edit that adds a schedule and its pause is
  not stopped. When a promote stops there, the schedule runs until the next one.
- A literal secret in a workflow's step inputs is not found, and travels.
- A local definition or vault file that does not parse is skipped and reads as
  removed here.
- A workspace with managed config is read from its local copy, as other read
  commands do. It can be behind its datastore, and hold an edit that was never
  published to it. The command names such a file, but does not see one that only
  the datastore has: its item reads as removed here, which is never sent.
- A dry run compares the local copy after the items are read from it, so an edit
  between the two is not seen. A send compares and collects again.
- A server behavior swamp made itself (`.swamp/auto-definitions/`) holds its
  name without being listed, so a create of a behavior of that name is refused,
  and the promote stops there.
- A new item sent to a serve older than swamp-club#5274 is created, and its
  read gives no definition, so the promote stops before its edit and leaves it
  as the create made it.
- An extension whose folder holds another one's is refused as edited when the
  two are recorded in different lockfiles.
- An argument under a key the loaded type does not declare, such as a global an
  upgrade has yet to rename, is not checked, and travels.
- A schema whose own code does what its type does not say is not followed: a
  custom check that replaces its value, or an overwrite that returns another
  type than its scalar. An extension's schemas are code an admin pulled.
- A sensitive mark on the key of a record or a map is not read, and neither is
  one a method's own `overwrite` moves a plain argument under. Both travel.
- `model.search` skips a server definition that does not parse, so one looks
  missing. A create's name check may not see it either, and a second definition
  of the name can be made.
- A client that dies after its pause succeeds and before it removes the pending
  pause leaves it in the record. If the user resumes the schedule before the
  next promote, that promote pauses it again.
- A workflow the caller may no longer read keeps its pending pause, and its
  schedule keeps running until someone who may read it pauses it. A workflow
  deleted on the server keeps one too, until `--drop-pause`.
- A caller who may pull extensions and may not reload the serve leaves them
  pulled and not loaded until an admin reloads. Each of that caller's promotes
  then exits 1, even after an admin reloads by hand, until a promote by someone
  who may reload records them.
- A dependency that is not sent, such as one removed there and not named by
  `--send`, loses the version pinned here: pulling what depends on it installs
  the latest.
- A create whose reply is lost, and that the server did make, needs
  `--existing` on the next run, since a pending record cannot tell this repo's
  create from another user's.
- Two first promotes of one workspace to one server at once start the same
  pending record. The one whose create is refused cannot tell the other's start
  from its own and may remove it; the other's confirm then fails, and its next
  run asks for `--existing`.
- A host on this machine reached by a LAN address is not recognised as one. Its
  workspace of the same name is still a repo its user registered and needs
  `--existing`.
- A host that predates `owner` in `workspace.get` is held to the ordinary rules
  on this machine too.
