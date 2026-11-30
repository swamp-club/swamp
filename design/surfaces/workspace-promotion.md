---
audience: operator, maintainer
enables: [serve]
last-verified: 2026-11-30 @ 09071f0a8
---

# Workspace promotion

**Status:** Designed, not built. It builds on
[serve workspaces](./serve-workspaces.md), whose host, `workspace.*` requests
and sign-in exchange are built. [Execution plan](#execution-plan) lists the
work.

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
with `--server`, in order. The serve gains no request. Two of its replies gain
one field, which [Digests](#digests) describes.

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
- **Secret values.** The server's vaults are filled by the people who hold the
  secrets.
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
The client refuses a workspace with local extension code, or a pulled extension
whose files differ from the lockfile's checksum of them, and names them
(`src/libswamp/extensions/local_edits.ts`). [Later](#later) says what local code
needs.

### Vaults

A vault type has no way to mark a config field as a secret, so a vault's config
is not sent. A vault the server lacks is created by `vault.create` from its type
and name. A `local_encryption` vault therefore gets the server's own key source
(`src/libswamp/vaults/create.ts`). A vault whose type requires config cannot be
created this way. The diff reports it and the command to run on the server, and
the other items are still sent.

After a send the client reads the key names of each vault on both sides, the
server's with `vault.list-keys`, and reports the names the server lacks. An
existing vault is never edited.

## Digests

An item's digest is the SHA-256 of the canonical JSON of its data, without the
fields each machine keeps for itself:

| Item      | Digest covers                                 |
| --------- | --------------------------------------------- |
| Behavior  | The definition without `id` and `typeVersion` |
| Workflow  | The definition without `id`                   |
| Vault     | Type and name                                 |
| Extension | Name and version                              |

The client computes every digest, the server's too. It reads a vault's type from
`vault.list-keys` and the extensions from `extension.list`. For a behavior or a
workflow it needs the stored definition whole, and `model.get` and
`workflow.get` leave fields out today, among them a behavior's `inputs` and
`checks` and a workflow's `concurrency` and `vaults`
(`src/libswamp/models/get.ts`, `src/libswamp/workflows/get.ts`). Both replies
gain a `definition` field that holds it. That is the only change to the serve.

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
replaces a literal id of a local item with that item's name. It refuses the
workflow when an id does not resolve to one item. An id computed by an
expression is sent as written, and the diff warns.

## The diff

The client compares three digests per item: the workspace's (L), the one last
sent (S) and the server's (R). A missing digest is written as –. The first row
that applies decides.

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

The client asks the server only for the items in L or S, so it never reads the
server's own. An item the caller may not read is reported and not sent, since
the client cannot tell what it would overwrite.

`--send <item>` sends the workspace's version of a conflict or of an item
removed there, and S becomes L. Without it the item is reported at every promote
until the two sides agree. The local item is never rewritten, since pulling
definitions back is not in this design.

## Sending

The client sends in this order, since each kind may need the one before:

| Item      | New                                                      | Changed         |
| --------- | -------------------------------------------------------- | --------------- |
| Extension | `extension.pull` of `name@version`                       | The same        |
| Vault     | `vault.create` with its type and name                    | Never           |
| Behavior  | `model.create` with its type and name, then `model.edit` | `model.edit`    |
| Workflow  | `workflow.create` with its name, then `workflow.edit`    | `workflow.edit` |

An edit carries the whole definition. It keeps the id the server gave the item,
whatever the content says (`src/libswamp/models/edit.ts`,
`src/libswamp/workflows/edit.ts`). So ids differ between the two machines, and
nothing here depends on one.

A new behavior or workflow is created by name and then edited, since a create
takes no definition. Between the two the client reads the item the create made
and records its digest as last sent. A promote that stops there finds the item
unchanged on the server next time and sends the edit.

Without `--yes` the client shows the diff and asks. Time may pass before the
answer, so it then reads the server's items again and stops if the diff is no
longer the one it showed.

A refused or failed request stops the promote, and the message names the item
and the serve's reason. Items already sent stay sent. Running the promote again
finishes it: an item already written equals the workspace's, so the diff says in
sync.

### Schedules

A workflow that had no schedule on the server and arrives with one would fire
before anyone has filled the server's vaults. So after an edit that adds a
schedule, the client pauses it with `workflow.schedule.pause` and a reason that
names the promotion. That covers a new workflow with a schedule and a change
that adds one. The user resumes it with `swamp workflow schedule resume` when
the server is ready.

The pause cannot come first, since `workflow.schedule.pause` refuses a workflow
with no schedule (`src/libswamp/workflows/schedule.ts`). When the pause is
refused or fails, the promote stops and says the schedule is running.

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
the client sends `serve.reload` after its last pull. That request also applies
an edit of `serve.yaml` that waits on the host, as the same command run by hand
does, so a diff with an extension to pull says a reload may follow. A caller
without the grant for it is told the command an admin runs. The promote stops
there with the extensions pulled, and carries on when run again after the
reload.

## The local record

`<config dir>/promotions.json`, schema-versioned, written atomically under its
own lock and never rewritten when it cannot be read. It is a file of its own
because the schema of `workspaces.json` drops keys it does not know, so an older
swamp that rewrites that file would lose the link
(`src/infrastructure/persistence/workspace_registry_file_repository.ts`).

A record is keyed by workspace name and server address. It holds:

- the local repoId, since a name can be removed and used for another repo;
- the name on the server;
- the digest last sent, per item.

One workspace may be promoted to several servers, each with its own record.

A record whose local repoId is not the workspace's is not used. The user is
told, and the next promote compares with no S. An item that differs on both
sides is then a conflict, never overwritten.

A promote that creates the server workspace starts its record empty. A server
workspace that someone else deleted and created again holds none of the items
sent, so each reads as removed there and is sent only with `--send`.

## The first promote

`--name` gives the name on the server. It defaults to the workspace's name.

1. **Sign in.** The client uses the stored sign-in to the host's address, by the
   rules of [serve workspaces](./serve-workspaces.md#sign-in).
2. **Look.** `workspace.get` on the root. A name that does not exist goes on to
   step 3. A name that exists and is in no record is refused as `already_exists`
   unless `--existing` says it is the user's. With `--existing` there is no S,
   so a difference is a conflict.
3. **Create.** `workspace.create` on the root. It needs `write` on
   `workspace:<name>`.
4. **Resume.** `workspace.resume` on the root, which needs `admin`. A caller
   with only `write` stops here. The message names the command an admin runs,
   and the record is kept, so the same command carries on after the admin has
   run it. Starting a workspace runs its code as the host's user, so `write`
   alone does not start one.
5. **Wait** until `workspace.get` reports ready, within a deadline. A workspace
   in `failed` stops the wait and shows the state.
6. **Exchange** the host sign-in for a workspace token, by the existing rules.
7. **Diff, then send.**

The record is written after step 3, so a promote that stops anywhere continues
from what the server reports. Each step asks the server first: an existing
workspace in the record is not created again, a running one is not resumed.

A host on the user's own machine shares the workspace registry, so a workspace
cannot be promoted there under its own name. The name is already taken. The
client says so and asks for a `--name`.

## Authorization

No new action, no new resource kind and no new check. Each request is authorized
as it is today.

| Part                      | Request                                                          | Where     | Grant                                                                                                                       |
| ------------------------- | ---------------------------------------------------------------- | --------- | --------------------------------------------------------------------------------------------------------------------------- |
| Create the workspace      | `workspace.create`                                               | Root      | `write` on `workspace:<name>`                                                                                               |
| Start it                  | `workspace.resume`                                               | Root      | `admin` on `workspace:<name>`                                                                                               |
| Look at it                | `workspace.get`                                                  | Root      | `read` on `workspace:<name>`                                                                                                |
| Read the server's items   | `model.get`, `workflow.get`, `vault.list-keys`, `extension.list` | Workspace | `read` on the item, or on the behavior kind for the extensions                                                              |
| New or changed behavior   | `model.create`, `model.edit`                                     | Workspace | `write` on the behavior, and `tag` where its tags change. A type in `restricted-model-types` needs `admin` on `access:*`    |
| New or changed workflow   | `workflow.create`, `workflow.edit`                               | Workspace | `write` on the workflow, `tag` where its tags change, and what `authorizeWorkflowEdit` checks for every step and expression |
| Vault created             | `vault.create`                                                   | Workspace | `write` on the vault                                                                                                        |
| Extension pulled          | `extension.pull`                                                 | Workspace | `admin` on the behavior kind                                                                                                |
| Types loaded after a pull | `serve.reload`                                                   | Workspace | `admin` on `access:*`                                                                                                       |
| Schedule paused           | `workflow.schedule.pause`                                        | Workspace | `write` on the workflow                                                                                                     |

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
`extension.pull` asks `admin` because pulled code runs as the serve's user. For
the same reason, sending local extension code will need `admin` when it is
built.

## Decisions

| Question                                            | Decision                                                                                                                                                                                 |
| --------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Own datastore or a prefix of one                    | Its own, as a hosted workspace has today                                                                                                                                                 |
| One new request or the existing ones                | The existing ones. Every rule of theirs then holds without being written again. The send is not one commit, and a promote that stops part way is run again                               |
| `write` or a new `promote` action for updates       | `write` on the definitions, as editing on the server is                                                                                                                                  |
| Who creates and who owns                            | `write` on the root's `workspace:<name>` creates; the creator is its first admin                                                                                                         |
| Do ids agree on the two machines                    | No. Items are matched by name, and the server gives each its own id                                                                                                                      |
| Two people updating one server workspace            | Allowed. Each sees the other's send as a server change or a conflict at their next promote                                                                                               |
| Are removals sent                                   | No, in the first release. Removing a behavior today removes its outputs, and live data blocks it without `--force`, so a removal would take the server's data. The diff reports removals |
| More than one server per workspace                  | Yes, one record each                                                                                                                                                                     |
| Keeping runs apart on a shared datastore            | Not in the first release. Each workspace has its own                                                                                                                                     |
| How a hosted serve loads a just-pulled type         | The client sends `serve.reload` when the pull did not reload                                                                                                                             |
| May `write` alone start a workspace its holder made | No. `admin` on the root                                                                                                                                                                  |
| May `write` without `admin` send extension code     | No. `admin`, as `extension.pull`                                                                                                                                                         |

The concept mock shows "the server keeps the old version in its history". That
is not true by default, and no command reads an old version. This design does
not promise it.

## The command

`swamp workspace promote <workspace> --server <host address>` with `--name`,
`--existing`, `--dry-run` and `--send <item>`, log and json output. `--dry-run`
shows the diff and sends nothing. Without it the command shows the diff and asks
before it writes, and `--yes` answers.

`swamp workspace promote` with a workspace already in the record updates it.
"Update on server" on the start page is the same command.

## Domain model

| Concept                     | Building block      | Notes                                                                                            |
| --------------------------- | ------------------- | ------------------------------------------------------------------------------------------------ |
| `PromotionItem`             | Value object        | Kind, name and content                                                                           |
| `ItemDigest`                | Value object        | Equal by value; made from an item's data without the fields above                                |
| `PromotionDiff`             | Domain service      | Three digest sets to one state per item; pure                                                    |
| `PromotionRecord`           | Aggregate root      | A workspace and a server address; last-sent digests; using a record from another repo is refused |
| `PromotionRecordRepository` | Repository          | Over `promotions.json`                                                                           |
| Promote                     | Application service | Builds the items, draws the diff, sends the requests, writes the record                          |

Tests, as the ddd skill maps them:

- Property tests for `ItemDigest` (key order, ignored fields and round trip
  change nothing, any other field change does), `PromotionDiff` (every state
  combination, a send followed by the diff is in sync) and `PromotionRecord`
  (the invariants hold over random commands).
- An integration test of the record repository beside an unknown later schema
  version and a concurrent writer.
- An integration test of promote against a serve on a temp repo: a new and a
  changed item of each kind, a stop between a create and its edit that the next
  run finishes, a refused edit, the pause after an edit that adds a schedule,
  and the reload after a pull.
- The reply schemas and access suites of `model.get` and `workflow.get`, for the
  `definition` field.
- Journeys that spawn the binary belong in `swamp-uat`.

## Execution plan

Each item is one lab issue and one PR. Each leaves `main` working.

1. **Item digests and the diff.** `ItemDigest`, `PromotionItem` and
   `PromotionDiff` in `src/domain/promotion/`. No I/O. Done when the property
   tests pass.
2. **The record.** `PromotionRecord` and `promotions.json`. Done when the
   integration test passes and the record survives an older swamp rewriting
   `workspaces.json`. After 1.
3. **The `definition` field** in the replies of `model.get` and `workflow.get`.
   Done when a caller with `read` gets back what an edit saved, and one without
   gets nothing more than today.
4. **`swamp workspace promote`, update and dry run**, for a workspace that
   exists, with conflicts sent by `--send`. Done when a second promote sends
   only what changed and a promote stopped part way finishes when run again.
   After 2 and 3.
5. **The first promote.** Create, resume, wait and continue. Done when a promote
   stopped at each step finishes when run again, and a caller without `admin`
   stops after create with the command to run. After 4.
6. **Documentation.** The manual page for `workspace promote` and the pointers
   in `design/`. After 5.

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
  not stopped.
- A caller who may pull extensions and may not reload the serve leaves them
  pulled and not loaded until an admin reloads.
