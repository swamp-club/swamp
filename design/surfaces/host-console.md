---
audience: operator, maintainer
enables: [serve]
last-verified: 2026-12-23 @ e6265a76a
---

# Host console

**Status:** Built. Behind `SWAMP_EXPERIMENTAL_SERVE_VIA_HOST=1`, the
root page of a [serve host](./serve-workspaces.md#the-host) becomes the host
console: one screen for the host and its workspaces, with no repo views. Every
item of the [execution plan](#execution-plan) is built: the Workspaces view
with its actions and log tail, the Host view with `host.get`, the Activity and
Access views (`packages/dashboard/src/views/host_console/`), and
`workspace.log` on the root.

## Outcome

With the gate on, a host's root is always `host-root`, an empty repo the host
made for itself ([The root](./serve-via-host.md#the-root)). Today `/dashboard/`
on that root is the standard dashboard over that empty repo. Workflows,
Behaviors, Data, Schedules and the rest are all empty, and only the workspace
switcher shows that this is a host.

Someone who opens the root wants to know three things:

- Which repos are served here, and at what address?
- Which are held by a terminal's `swamp serve`, and which run in the background?
- What is failing, and why?

Today only `swamp serve host status` and `swamp serve workspace …` answer them.
The host console answers them on the root page.

## Scope

| Page                                                      | With the gate on                                                                                                      |
| --------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `/dashboard/` on a gated host's root                      | The host console                                                                                                      |
| `/dashboard/w/<name>/…`                                   | The standard dashboard, unchanged. The switcher's "Host root" entry becomes "All workspaces", which opens the console |
| An ungated host's root, a lone serve, the local dashboard | Unchanged                                                                                                             |

## On by default behind the gate

There is no setting and no opt-in. A host started with the gate always runs its
root as the console.

The root cannot read the gate itself. The host clears the variable from every
process it starts, and `src/domain/serve/serve_via_host_gate.ts` is the only
module allowed to read it. Inferring the gate from a host record is unreliable,
since a stale record can outlive a gated host. So the host declares it:

- The host reads the gate once and passes the hidden `--host-console` flag to
  `host-root`, beside `--host-workspaces-dir` and `--host-address`
  (`serveChildArgs` in `src/serve/host/serve_process.ts`). No `host.yaml` key,
  `serve.yaml` key or CLI flag turns it on or off.
- `--host-console` is refused unless it comes with `--host-workspaces-dir` and
  `--host-address`, as those two are refused unless given together
  (`hostRootWorkspaces` in `src/serve/host_root_workspaces.ts`). So a
  `swamp serve --host-console` that a host did not start is refused.
- A root started with the flag answers `/auth/info` with `console: true` beside
  `hostRoot: true` (`src/serve/auth_exchange_handler.ts`). `parseAuthInfo` reads
  it (`packages/dashboard/src/client/connection.ts`).
- `AppShell` renders `HostConsole` instead of `Dashboard` when the page has
  `hostRoot`, `console` and no workspace segment
  (`packages/dashboard/src/App.tsx`). Sign-in, the session cookie and the socket
  are unchanged.
- The flag is hidden and exists with the gate on and off, so the help schema
  does not change. `integration/serve_via_host_gate_rules_test.ts` holds
  unchanged.

When the attached path becomes the default, in its own breaking migration, the
console becomes the root page on every host and the flag goes. `hostRoot` alone
is then enough.

## Layout

The sidebar has four views in place of the repo views. Each entry arrives with
its view, so the sidebar never links to one that is not built:

1. **Workspaces**, the default. A strip, then a table, and an inspector for the
   selected workspace. The strip shows the host's state, address, version,
   how it was started and its uptime from `host.get`, and the root's auth mode.
   It reads `host.get` when the view opens and on each read of the list, with
   no timer of its own, keeps at most one read out, and says the record could
   not be read when a read is still out after 5 s
   (`packages/dashboard/src/client/host_strip_read.ts`). The address is text,
   never a link, and a missing, stale, unreadable or failed record shows that
   state in place of the facts.
2. **Activity**, at `/dashboard/activity`. The root's own audit log over the
   last 24 hours, newest first, read with `audit.query` and its `actions`
   filter. It shows the workspace requests that change something
   (`workspace.create`, `suspend`, `resume`, `delete` and `sign-in`) and how
   sign-ins ended (`auth.exchange.completed` and `denied`,
   `auth.login.completed`, `denied` and `expired`,
   `auth.sign_in_code.redeemed` and `refused`), as `ACTIVITY_ACTIONS` in
   `packages/dashboard/src/client/host_console_activity.ts` lists them.
   `workspace.list` and `workspace.get` are left out: the console reads the
   list every 5 s and each workspace's switcher every 30 s, so they would bury
   everything else. A terminal's attached start makes no root request, so it
   does not appear here. The view reads when it opens and on Refresh, asks
   `audit.query` for `newest` pages and follows their cursor back from the end
   of the window, and stops at 2000 events, so past that the view keeps the
   newest and says how many the window holds.
3. **Access**, at `/dashboard/access`. The root's grants on the `workspace`
   resource kind, read with `access.grant.list` and grouped by pattern:
   `workspace:*`, then prefixes, then single workspaces. Above them, Root
   admins lists the grants of `admin` on `access:*`, since a root admin passes
   every workspace check with no workspace grant. Each row shows every action,
   the effect with a deny marked, and any condition or methods. The view lists
   grants and does not work out who is finally allowed. It is read-only
   ([open question 2](#open-questions)) and gives the `swamp access grant`
   commands to copy. It does not list `workspace-log` grants.
4. **Host**, at `/dashboard/host`. The host record from `host.get`, with the
   host's uptime beside its start and its capabilities as text; the root's
   workspace (`host-root`, at `/`), its auth mode from `/auth/info`, marked when
   it is `none`, its health from its health stream and version from
   `server.version`; and the CLI commands that manage the host:
   `swamp serve host status` and `stop`, and `swamp serve host daemon status`
   and `disable` for a host the daemon started. Stopping the host is a command
   to copy, not a button, since it would take the page down with it. The
   commands act on the state folder of the OS user who runs them, so the view
   says to run them as the user who runs the host. They are fixed text, and
   every string the reply carries, the address included, is shown as text and
   never as a link: the record is a file any process of that user can write. The
   view reads `host.get` when it opens and on Refresh, and does not poll; the
   uptime counts on from the reply while the tab is in view; the Workspaces
   strip reads the same record. A caller refused the health stream still sees
   the record.

   Between the root and the commands, **Recent lifecycle requests** lists the 5 newest
   `workspace.create`, `suspend`, `resume` and `delete` requests on the root
   in the last 24 hours, read with `audit.query` and `newest`: when, the
   request, the workspace and the result, with an **All activity** link to the
   Activity view. Sign-ins are left out, as they change no workspace. The
   table is shown only when `consoleViews.activity` allows Activity, and it
   is read with `host.get`, never polled. A refused request's own event says
   only that it failed; the reason is on the access denial the same request
   wrote just before it, so for failed rows a second `audit.query` reads the
   denials in their span and joins them by request id and principal
   (`readRecentRequests` in
   `packages/dashboard/src/client/host_recent_requests.ts`). The reason is
   fixed text chosen by the denial's code, never a string from the log; a
   root that HMACs its audit fields stores the code as a hash, so there a
   refused row shows Refused with no reason. A
   failure with no denial, such as a name already taken, shows Failed, since
   the audit log keeps no reason for it; one whose denials the read could not
   cover shows Not completed. A terminal's `swamp serve` starts its workspace
   without a request, so that start is not listed.

Whether Activity and Access are listed comes from the root: a console root's
`workspace.list` sends `consoleViews`, whose `activity` is the `admin` on
`access:audit` that `audit.query` checks and whose `access` is the `read` on
`access:grant` that `access.grant.list` checks, from the same decision as the
requests (`handleWorkspaceList` in `src/serve/handlers/workspace_handlers.ts`).
A grants reload reaches the sidebar with the next read of the list. Until the
first list is read, `/dashboard/activity` and `/dashboard/access` show loading;
a caller the root does not allow Activity gets the panel below for
`/dashboard/activity`, which is also a repo view, and one not allowed Access
gets the Workspaces view.

A deep link to a repo view on the root, such as `/dashboard/workflows`, shows a
"This page lives in each workspace" panel that links to the same view in each
workspace, query and hash included, instead of an empty list.

When the root's auth mode is `none`, a banner says that anyone on the machine
can manage these workspaces. It names where to set an auth mode: `host-root`'s
own `.swamp/serve.yaml`.

With no workspaces, the page says "No workspaces yet. Run `swamp serve` in a
repo to serve it here, at `/w/<name>`", that it runs while that terminal stays
open, and that New workspace creates an empty one, with a button that copies the
command (`EmptyWorkspaces` in `ConsoleNotices.tsx`).

## The workspace table

What needs attention comes first, under its own heading: failed, then refused,
then needing approval, then backing off, A to Z in each. Everything else
follows, A to Z. With nothing in the first group the table has no headings
(`arrangeWorkspaces` in
`packages/dashboard/src/client/host_console_workspaces.ts`). The tab title leads
with the number that need attention on every view of the console, such as "(3)
Swamp Dashboard", and with nothing at zero.

Rows hold still while a mouse is over the table's panel or a workspace is
selected (`holdArrangement` in
`packages/dashboard/src/client/workspace_arrangement.ts`).
A held row keeps its place, its group and its match with the filter while its
state goes on updating; a workspace that goes is dropped, and a new one joins
the end of its group. So with the inspector open a new failure does not rise
to the top, but its pill, the chips and the tab title show it. Changing a filter
arranges the rows afresh.

Under the heading is a chip for All and for each state, in the order Failed,
Refused, Needs approval, Backing off, Starting, Ready, Stopped and Not running,
leaving out states with none. A chip shows only that state's workspaces, and
choosing it again shows all. The chosen chip stays when its state empties.
Beside New workspace, a Filter by name field narrows the table to names that
contain the text, case ignored. The two combine, and the table says so when
nothing matches. The chips count the whole host whatever the filters, and the
panel count reads "N of M". A selected workspace the filters hide keeps its
inspector open.

Both filters are in the URL, as `q` and `state`, so Back, a reload and a shared
link keep them, as does selecting a workspace. They are the view's own: opening
it from another view starts with none.

The columns are Name, State and Held by, and each row ends in its one
[action](#actions). Whose, Restarts and the address are in the inspector.

Beside the name is the workspace's auth mode, such as "auth: none", only when it
and the root's are both known and differ: amber for `none`, grey otherwise
(`authModeMark` in `packages/dashboard/src/client/host_console_workspaces.ts`).
A `none` workspace under an `oauth` root is the case to catch, and marking every
`none` would be noise on a laptop. The mode is what the serve last reported, so
one that has not listened since the host started has no mark. The mark is a hint
and not a check: workspace code runs as the host's user and can write the file
it is read from.

A click anywhere on a row opens the inspector, except on a link or a button,
anywhere in the action's cell, or when it ends a text selection (`opensDetails`
in `packages/dashboard/src/client/workspace_row_click.ts`). The action's cell is
left out whole because Resume sends with no confirmation, so a near miss does
nothing. The name is a real link to it, so it opens in a new tab and is the
keyboard's way in.

The table always fits its panel: the columns have fixed shares, a long name
wraps, and a reason is cut to one line with its full text in the inspector. The
layout goes by the width of the list, not of the window. At 760px or less, as
with the inspector open on most screens and on a phone, each row is two lines:
name and action, then state and Held by.

Opening or closing the inspector changes the height of every row, so the page
scrolls to keep the chosen row where it was on screen. A selection whose row was
not on screen, such as a deep link or a workspace just created, scrolls to the
row once the list has it, as does closing an inspector that took the list's
place (`useRowInView` in `packages/dashboard/src/hooks/useRowInView.ts`).

**State** shows `HostWorkspaceState`
(`packages/dashboard/src/client/host_workspace_list.ts`) as words: Ready,
Starting, Backing off, Failed or Stopped, and Not running before the host has
written a status. **Refused** is the console's own word, for a workspace the
host will not run, such as one with the wrong auth mode or a missing folder. The
host reports it as stopped, so the page tells it from a stop: it is wanted
active, stopped with a reason, and its terminal did not close (`shownState` in
`packages/dashboard/src/client/host_console_workspaces.ts`). The actions still
go by the host's state. A workspace whose wanted file cannot be read, or whose
removal keeps failing, is not wanted active, so it is not Refused; its reason
says what is wrong.

**Needs approval** is a third: the host reports the workspace as starting, and
the list says when the code its serve waits on expires (`approvalExpiresAt`). It
is kept apart from Starting because it ends only when someone acts ([Needs
approval](#needs-approval)). Its restart count is left out, since each code that
ran out is one.

Failed and Refused are red. Needs approval and Backing off are amber, and so is
a workspace whose terminal closed. Any other stop was asked for, and is grey.
The selected row is neutral with an accent bar on its left edge, since an accent
tint is the same colour as the Ready pill.

**Suspending** and **Removing** are the console's words too, for a change the
host has accepted and not finished, whoever asked for it. The host reports a
serve that is stopping as ready or starting until it exits, so the page works
them out from what the workspace should be: Suspending when it is wanted
suspended and is still ready, starting or backing off, and Removing when it is
wanted deleted and is not Your repo, which the host never removes
(`pendingChange` in `packages/dashboard/src/client/host_console_workspaces.ts`).
A failed workspace that is suspended stays failed, so it is not Suspending. The
word is only what the row and the inspector show: the chips, the filter and the
Needs attention group still go by the host's state, so no row moves.

Beside the word is how long it has been pending, counted each second from
`changedAt` by the browser's clock. After 120 s it reads "still not stopped
after 2m 10s". While a change is pending the restart count beside the state, the
next try, Should be and a suspend's old reason are left out, and Held by reads
Stopping for as long as the serve may still be up.
A suspend that is resumed before the serve exits reads Ready while it drains,
since the list does not say that a stop is under way.

Beside the state is a time: how long ago it failed or was refused, when the next
try is, or how long ago it was suspended. A failure's and a refusal's is
`observedAt`, the host's last status write, so it can read too recent: a host
that restarts writes it again, as does a terminal closing on a workspace that
had already failed. A suspend's is `changedAt`, which for a workspace created
without starting it is when it was created. A terminal's stop has its time under
Held by instead. The inspector uses the same words, colours and times. After
them is the fixed reason text that `workspace.get` already gives.
The host's own reason stays in the status file, since it can hold host paths and
stderr (`reasonShown` in `src/libswamp/hosted_workspace/deps.ts`). The fixed
text points to `swamp serve host status`, and to the workspace's log where the
reader has one, which only a console root does. A failed removal is the host's
own error, which that log never holds, so its text names only the command.

**Held by** says whether a terminal holds the workspace. The root works it out
from what it already reads: the wanted file's `start` field and the status
file's reason. It adds no field to the status file and never tries the owner
lock.

| Wanted file                            | Status file       | Shown as                | Meaning                                                    |
| -------------------------------------- | ----------------- | ----------------------- | ---------------------------------------------------------- |
| `wanted: deleted`                      | Any               | Not running             | It is being removed, and nothing holds it                  |
| No `start`, `wanted: active`           | Any               | Background              | Runs until suspended                                       |
| No `start`, not `wanted: active`       | Any               | Not running             | Suspended, so the host does not run it until it is resumed |
| `start: attached`                      | None written yet  | Not running             | The host has not acted on it yet                           |
| `start: attached`, `wanted: suspended` | Any               | Stopped by its terminal | Its `swamp serve` was stopped with Ctrl-C                  |
| `start: attached`                      | Reason `no owner` | Terminal closed         | The host stopped it because no terminal holds it           |
| `start: attached`                      | Anything else     | Terminal                | Ctrl-C in that terminal stops it                           |

The first row that matches applies. A registered repo with no wanted file is
read as `wanted: suspended`, since the host never starts it. A delete drops
`start` as a resume or suspend by anyone else does; the first row also covers a
deleted record written before that.

A closed terminal still shows as Terminal until the host's next rescan, at most
5 s later, when the host writes the reason `no owner`
([Ownership](./serve-via-host.md#ownership)).

Under Stopped by its terminal and Terminal closed the table says how long ago
the workspace stopped ("stopped 18m ago"). The two read different times.
Stopped by its terminal reads `changedAt`, since the terminal's Ctrl-C writes
the wanted file. Terminal closed reads `observedAt`, the time of the host's last
status write: the host writes only the status file when a terminal closes, so
`changedAt` there is when the terminal started the workspace. The status file
is rewritten when the host stops and starts again, so after a host restart
`observedAt` is the new host's first write, not the moment the terminal closed.

Beside the state is the restart count, the summary's `restarts`, when it is
above 0 and says something about the state now: red when the workspace is
failed, and amber while it is starting or backing off. The count lasts until the
host restarts, so on a workspace that has settled it is history, and only the
inspector shows it. There it is a dash when the host has written no status.

The Held by column's header is a button that opens a legend above the table. It
is a block in the page, not a popover, so the panel cannot clip it and Escape
still closes the inspector. The legend gives each Held by value a line in its
own words, not the Held by table's (Terminal says it stops when that terminal
exits). It says Unknown is a workspace whose wanted or status file the host
could not read, and that Keep running turns a terminal workspace into a
background one (`HeldByLegend`, which takes each label from `heldByLabel`). It
shows only with the table, so not when the filters match nothing.

**Whose** comes from the summary's existing `owner` field. "Your repo" is one
the operator registered (`operator`). "Created here" is one a request created
(`host`). "Unknown" is one whose owner could not be read because the registry
was unreadable.

Whose and Held by use different words on purpose. "Owner" already names both the
summary's `owner` field and the owner lock, so the console and this doc say
Whose for the first and Held by for the second, and never "owner" alone.

## Actions

Each action is shown only when it applies, and enabled only when the caller's
grants allow it.

| Action                      | Request                                                | Shown when                       | Notes                                                                                                                                                                                                                    |
| --------------------------- | ------------------------------------------------------ | -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Open                        | None                                                   | Ready                            | Opens `/dashboard/w/<name>/`                                                                                                                                                                                             |
| Copy address, Copy CLI flag | None                                                   | Always                           | `<host>/w/<name>` and `--server <address>`                                                                                                                                                                               |
| Keep running                | `workspace.resume`                                     | Held by Terminal                 | A resume writes no `start`, so the workspace keeps running after its terminal closes. It also replaces the terminal's record, so that `swamp serve` says who changed the workspace and exits 0. The confirmation says so |
| Suspend                     | `workspace.suspend`                                    | Ready, starting or backing off   | For a workspace a terminal holds, the confirmation says its `swamp serve` will exit                                                                                                                                      |
| Resume                      | `workspace.resume`                                     | Stopped, failed, Terminal closed |                                                                                                                                                                                                                          |
| Delete                      | `workspace.delete`                                     | Created here                     | Needs the name typed to confirm. Not shown for Your repo or Unknown. For Your repo, the More menu names `swamp workspace remove <name>`, which keeps the folder                                                              |
| New workspace               | `workspace.create`, then optionally `workspace.resume` | The toolbar                      | The name is checked with the rule `parseWorkspaceName` applies, and a valid, unused name previews its `<host>/w/<name>` address from `host.get`. The dialog names the creator its first admin except under auth mode `none`, where `workspace.create` grants none. "Start it now" is ticked by default                                                                                                                      |

The actions sit in the inspector's header, and New workspace in the page header.
One action leads as the primary button: Open when ready, else Resume when it is
offered, and none while a workspace starts or backs off. Suspend, Keep running
and a Resume beside Open are secondary. Copy address, Copy CLI flag, Delete and
the remove command sit in a More menu (`inspectorActions` in
`packages/dashboard/src/client/workspace_actions.ts`).

Each row of the table also ends in Open when the workspace is ready, else in Resume
where the inspector offers it (`rowAction` in
`packages/dashboard/src/client/workspace_actions.ts`). A Resume sent from a row
and from the inspector is the same request, so neither can send it twice, and a
refusal is shown in the row unless the inspector is showing it. Any other row ends in
nothing: one that is starting or backing off, and a failed or stopped one that a
terminal still holds, whose only way on is Keep running. Keep running, Suspend
and Delete stay in the inspector with their confirmations.

Resume is also shown for a workspace created without starting it, which has no
status yet, and never while a terminal holds the workspace: a resume clears
`start`, so the terminal's `swamp serve` exits, and only Keep running, whose
confirmation says so, offers that.

No action is shown while a workspace is Suspending or Removing, Open included,
since its serve is on its way out. The copy actions and the remove command
stay. One line in the inspector takes their place, "Stopping its serve. Running
work gets time to finish.", and after 120 s says the serve has still not
stopped, with a button to its log.

Whether an action is enabled comes from the root: a console root's
`workspace.list` sends, on each workspace, `allowed`, saying whether this
caller may suspend, resume or delete it. Keep running reads `resume`. The
page never works out grants for itself. A disabled action says why in its
tooltip, and a refusal the server still sends is shown in the inspector. New
workspace is always enabled, since `write` on `workspace:<name>` depends on the
name typed; a refused create is shown beside the name, and a create whose
start is refused says the workspace was created.

Delete's confirmation needs the name typed exactly. Keep running's says the
terminal's `swamp serve` reports its record changed by someone else and exits;
it does not name who.

On Your repo, only the root's admins may suspend or resume (`adminOnlyRefusal`
in `src/libswamp/hosted_workspace/deps.ts`). A workspace a terminal holds is
almost always Your repo, so Keep running is in practice a root admin's action. A
terminal's own Ctrl-C does not undo it
([The attached start](./serve-via-host.md#the-attached-start)).

### How an action ended

The page follows each of its own actions to its end and says so in a message at
the bottom of the page, on every console view: "homelab suspended", "ml-sandbox
failed again" (`packages/dashboard/src/client/workspace_progress.ts`). Each
workspace has its own, so several can be under way. The messages sit in a live
region that is always on the page, which a screen reader announces. One that
went well leaves after 10 s, not while it is pointed at or focused. A failure
stays until it is dismissed or the workspace is sent another action, and links
to its details.

An action not settled ([Refresh](#refresh)) after 120 s is said to be still
under way, once, and still followed. A Resume is not while the workspace needs
approval, and its 120 s start again once it no longer does. That is judged only
on a list read after the limit, so a tab that was hidden never says it of an
action that has ended. A workspace that was failed and fails again while no list
was read is told by `observedAt`, which the host has written since. A change
someone else makes in the meantime ends the following without a message, and
someone else's own actions get none. A reconnect starts the console again, so an
action under way then gets no message, but its row still says Suspending or
Removing.

## The inspector

The inspector is there to say why a workspace is failing, so it fills the
window's height and gives the log all that its header leaves. The header holds
the name, the state, the reason and the actions. Below it are only the facts that
explain the state: Should be, Restarts, Last exit, Last change and Held by.
"Should be", what the host should keep the workspace at, shows only when the
state differs from it (`wantedDiffers` in
`packages/dashboard/src/client/host_console_workspaces.ts`).

Every other fact is behind More details, which starts closed for each workspace:
Whose, the creator of a workspace created here, the address, the rest of what
the host knows of the serve ([The host's facts](#the-hosts-facts)) and
[how the repo is set up](#how-the-repo-is-set-up). They would take the height
the log needs, so a new fact goes there unless it explains the state. Opening it
shrinks the log to its least height, and past that the inspector scrolls.

Each label sits beside its value, in two columns where they fit and one where
they do not. The Host view lays out its facts the same way
(`packages/dashboard/src/views/host_console/Fact.tsx`).

It is a column beside the whole page, not only the list, so it needs no
scrolling to fit, and it stays in view as the page scrolls. In a window too short for the log's least height
the inspector scrolls. At 900px wide and under it takes the page's place, with
Back to workspaces to return, and only the notice that the list is stale stays
above it. It covers nothing, so it needs no focus trap.

Choosing a workspace moves focus to the inspector's heading. Closing it, by its
button, Escape or Back, returns focus to that workspace's row without scrolling
the list, or to the name filter when the row is gone or filtered out. When a
delete sent from this page lands with its inspector open, the inspector closes
and focus goes to the next row, else the one before it, unless the reader has
moved the focus elsewhere. A workspace someone else deleted keeps its inspector,
which says it is no longer on the host. A page load or a reconnect moves no
focus. Cancelling a confirmation returns focus to the button that asked, and
sending an action moves it to the heading, since the button is then disabled or
gone. Escape in the log's find, the More menu or a dialog acts on that alone.

For a workspace in backoff, the reason also counts down to the host's next
try, "The host tries again in 8s.", from `retryAt` on the list, ticking each
second, and says "The host is trying again now." once that time has passed,
until a list read shows the new state (`retryText` in
`packages/dashboard/src/client/host_console_workspaces.ts`). The count uses the
browser's clock against the host's, so a console on another machine is off by
the difference between them. The table counts the same time in fewer words,
"next try in 8s", then "trying again now".

The creator comes from `workspace.get`, which a console root answers with
`creator` for a workspace created here. `workspace.list` never sends it: any
authenticated principal may list, while `get` needs `read` on
`workspace:<name>`. A refused `get` leaves the creator out. In `oauth` mode the
creator is a subject, so `get` also sends `creatorName`, the username serve has
learned for that subject from its access lists, OAuth logins or server tokens,
or null when it has none; the inspector then shows the subject.

No other host path and no raw stderr reaches the page except through the log.
The log has its own permission: `read` on `workspace-log:<name>` ([Reading a
workspace's log](#reading-a-workspaces-log)). Who can read this, in the log's
toolbar, says so, that the root's admins pass unless a deny refuses them, and
that each read is audited; in auth mode `none` it says instead that anyone who
can reach the host may read it.

The log tail follows `workspace.log` for the selected workspace while the
inspector is open and the workspace is listed, asking for the last 1000 lines,
the most the request allows. Choosing another workspace cancels the follow and
starts one for it. The page keeps the newest 2000 lines and 1 Mi characters of
messages, and says how many earlier lines it no longer keeps, how many lines
were not the host's JSON, and when a limit on the host cut lines. Each message
is shown as text, never as a link, with terminal escapes and control characters
other than tab and newline removed. A caller refused `read` is told the grant it
needs. An unavailable log, a failed read and a follow that ended `lagged`,
`session_ended` or `access` offer Follow again, which reads a fresh tail; one
ended by `deleted` or `owner_changed` does not. A dropped connection remounts
the console, which follows afresh once it reconnects. The page holds one follow,
so it never meets the limit of 4 (`host_console_log.ts` in
`packages/dashboard/src/client/` and `WorkspaceLog.tsx`).

Find narrows the log to lines whose message contains the text, case ignored.
Problems only keeps errors, warnings and every line from stderr, which the host
records at level `info`. Clearing them leaves the line being read in place, so
the lines around a match can be read. Copy takes the lines shown, as the cleaned
text on the page, so no terminal escape reaches the clipboard.

### The host's facts

| Fact       | Shown                                                                       | Sent on | From                                                    |
| ---------- | --------------------------------------------------------------------------- | ------- | ------------------------------------------------------- |
| Auth mode  | `none`, `token` or `oauth`, with "when it last ran" unless it is ready      | list    | The child's listening line, kept after the child exits  |
| Up since   | While it is ready                                                           | get     | When the supervisor saw it become ready                 |
| Last exit  | Its code, or "No exit code" for a signal or a failed spawn, and how long ago | get     | The supervisor, since the host started                  |
| Registered | How long ago                                                                | get     | `createdAt` in the workspace registry                   |
| Folder     | To the root's admins only                                                   | get     | The folder the registry names, as its real path         |

Last exit is in view and the rest are behind More details. Each is left out when
it is not known. The page reads `workspace.get` when a
workspace is chosen and again when the list's `observedAt` or `changedAt` moves.
A refused read is not sent again until another workspace is chosen, so it adds
one denial to the audit log and not one per change
(`packages/dashboard/src/client/workspace_detail_read.ts`). Up since, Last exit
and the cause of a refusal show only while the reply's `observedAt` is the
list's, so they never describe another status than the state beside them.

The auth mode is on the list, so every caller who can list workspaces sees it,
and not only those with `read` on one: the table's mark needs it for every row.
A caller learns the same by opening the workspace's address.

When the host will not run a workspace, `workspace.get` names the cause from a
fixed list (`src/domain/serve/workspace_refusal.ts`), and the inspector shows
the page's own text for it in place of the general reason. The host's own words
stay in the status file, since they can name a host path. The table keeps the
general reason.

The folder goes to the root's admins, who can read paths in the log already,
unless a deny refuses them. A caller through an integration or a delegation is
held to its ceiling and is not one. In auth mode `none` every caller is a root
admin, so anyone who reaches that root sees folders, as they can read every log;
the host refuses a `none` root off loopback, and behind a proxy unless
`host.yaml` says the proxy authenticates every caller. A caller who is not an
admin gets no `folder` key rather than a refusal.

### How the repo is set up

At the end of More details a Repo group says how the workspace's repo is set up, as
its own serve last reported it: the datastore's kind and format (v2 or v3), the
deployment mode, the vault kinds, and the extensions with their versions behind
a count that opens. Beside its heading is how long ago that was reported. The
time is always shown, running or not: a serve that has just started, or whose
report failed, still shows the report before it.

The fields are the fingerprint's own, picked from its allowlist
(`HostedRepoFacts` in `src/domain/serve/hosted_repo_facts.ts`), so no hostname,
path, username, grant or secret can be among them. The fingerprint's TLS and
loopback fields are left out, as the host terminates TLS and every child listens
on loopback.

The serve reports when it becomes ready and again after a reload that changes
the facts. Until then the group does not follow the repo: a vault created since,
or an extension updated with no reload, shows after the next reload or start.
The extensions are those in the lockfile, so a local one in the repo's own
folder is not listed. There is no group until the serve has reported.

### Needs approval

A workspace in `oauth` mode with no collective key, and with a client to register
or a name to look up, waits on a person the first time it starts
([One approval for OAuth](./serve-workspaces.md#one-approval-for-oauth)). The
inspector then has a panel above the log
(`packages/dashboard/src/views/host_console/ApprovalPanel.tsx`) with the
workspace's name, the code to compare and copy, a link that opens the
provider's page in a new tab, and the time left. It says that the client is
registered on the account signed in to that browser, which may not be the one
used here.

- The code and link go at zero, and the panel says the next code is on its way:
  the serve exits, and the host starts it again with a new one.
- The time left is the seconds `workspace.get` sent, counted from when the reply
  came, so a browser whose clock is wrong still shows the right time.
- The link is offered only for a URL on the root's own `oauth-provider`, over
  https and with no user info (`src/libswamp/hosted_workspace/approval.ts`). Any
  other URL is shown as text, with its host named, since the workspace chose it.
  A root in another auth mode has no provider to compare, so it never links.
- A caller without `allowed.approve` is told to ask one of the root's admins, and
  is sent no code.
- A pending suspend or delete takes the panel away.

## Server-side additions

All are small and additive. None of them touch an ungated host.

1. **`--host-console` and `console: true`** in `/auth/info`, as above.
2. **`HostedWorkspaceSummary` gains `start`, `heldBy`, `changedAt` and
   `observedAt`**
   (`src/libswamp/hosted_workspace/deps.ts`). `summarizeHostedWorkspace` already
   reads the wanted file and the status file, and works out `heldBy` from them
   as the [table](#the-workspace-table) says. The reason `no owner` becomes a
   constant in `src/domain/serve/`, which the reconciler's `heldReason`
   (`src/serve/host/workspace_reconciler.ts`) writes and the summary compares
   against, since libswamp imports nothing from `src/serve/`. `reasonShown`
   gains a case for it, "Its terminal closed, so the host stopped it." A
   `failed` workspace keeps the failed text whatever its reason, since the host
   writes `no owner` over the reason of a serve that kept exiting once its
   terminal gives up.
   `parseHostWorkspaceList` drops fields it does not know, so the switcher is
   unaffected. Only a root started with `--host-console` sends the four
   fields, so an ungated root's replies are unchanged. `observedAt` is the
   status file's `updatedAt`, null when there is no status file or it cannot
   be read. `heldBy` is one of
   `background`, `not_running`, `stopped_by_terminal`, `terminal_closed` or
   `terminal` (`heldByOf` in `src/domain/serve/workspace_held_by.ts`); it is
   null when either file cannot be read, and `start`, `heldBy` and `changedAt`
   are null when the wanted file cannot be read.
3. **`host.get`** on the root reads the host record
   (`src/domain/serve/host_record.ts`). It returns the address, version,
   `startedBy`, state, uptime from `processStart`, whether the record is live,
   and the host's capabilities. The record is a file any process of the host's
   user can write, so the root sends only capability names of lowercase letters,
   digits and hyphens, at most 64 characters and at most 16 of them, and the
   page keeps to the same rule. Any authenticated principal may ask. It sends no
   pid: a pid is useful only to someone who can already reach the process on the
   machine, and the page has no way to act on it. The rest is what
   `swamp serve host status` already shows to the OS user, and the caller
   already knows the address. The reply is `found` with those fields, or
   `absent` or `unreadable` with no reason, since a read error can name a host
   path (`hostGetData` in `src/serve/host/host_summary.ts`). `uptimeMs` is null
   unless the record is live and its `processStart` reads as a time
   (`processStartedAtMs` in `src/domain/serve/process_start.ts`, for the Linux,
   macOS and Windows probes' tokens). Only a root started with `--host-console`
   answers it; any other serve refuses it with `not_a_host_root`. It makes no
   access decision, so an integration client or a delegated session reads it
   too, as it reads `server.version`. A field added to the reply must stay as
   harmless to such a caller.
4. **`allowed` on each workspace in a console root's `workspace.list`**:
   `suspend`, `resume` and `delete`, each true when the caller holds `admin` on
   `workspace:<name>` and the request's own pre-write decision would let it
   through (`changeOutcome` in `src/libswamp/hosted_workspace/deps.ts`, which
   `changeHostedWorkspace` runs under its lock). It is on list, not get, because
   `admin` does not imply `read`, and the console already polls list. List may
   carry it while it may not carry `creator`: it is the caller's own reach, which
   a refused request would tell them anyway. It is read without the lock, so it
   is a hint the request decides again.
5. **`workspace.log`** returns the last lines of a workspace's log
   ([Reading a workspace's log](#reading-a-workspaces-log)).
6. **`retryAt` on each workspace in a console root's `workspace.list` and
   `workspace.get`**: the ISO time the host next starts a workspace in
   backoff, else null. The host's supervisor already knows it
   (`retryAt` in `src/domain/serve/managed_serve.ts`); a gated host writes it
   to `<name>.retry.yaml` beside the status file while in backoff, with the
   `updatedAt` of the status write it belongs to. The root reads it only for a
   status in backoff with the same `updatedAt`, and the host gives each status
   write of a workspace a later `updatedAt` than its last, so a file left from
   an earlier backoff reads as null, and any file it cannot read, a link or one over
   1 KiB included, also reads as null (`readHostedWorkspaceRetryAt` in
   `src/infrastructure/persistence/hosted_workspace_status_file.ts`). A retry
   file the host cannot write or remove is logged or left, and never holds
   back the status write or a workspace's removal.

7. **The host's facts**: `authMode` on `workspace.list` and `workspace.get`, and
   `upSince`, `lastExit`, `refusal`, `registeredAt` and, for a root admin,
   `folder` on `workspace.get`, all from a console root only. A gated host
   writes the first four to `<name>.facts.yaml` before the status write they
   belong to, paired by `updatedAt` as the retry file is, and skips the write
   when it knows none of them. The root reads the file after the status file,
   takes only known words, whole numbers and times from it, and reads any other
   file as null (`readHostedWorkspaceFacts` in
   `src/infrastructure/persistence/hosted_workspace_status_file.ts`). A facts
   file the host cannot write or remove holds nothing back. The supervisor
   reports a status on a change of state, a refusal, a restart, a new try or an
   approval that starts or ends, and every ready and exit is one of these, so
   the facts need no write of their own.

8. **How the repo is set up**: `repo` on `workspace.get` from a console root,
   null until the workspace's serve has reported. `workspace.list` never sends
   it, since any authenticated principal may list.
   - The serve collects it in the background once it is ready, so readiness
     never waits for it, and prints it as one `status: "repo"` line
     (`src/serve/hosted_repo_reporter.ts`, `src/serve/repo_report_line.ts`). A
     line names as many extensions as fit in 8192 characters, where the host
     cuts it, and `extensionsTotal` says how many there are.
   - The supervisor takes a child's reports at most once every 5 s, the latest
     winning, since each one causes a status write and that wakes a rescan of
     every workspace. The status write moves `observedAt`, which is what makes
     an open inspector read `workspace.get` again.
   - A gated host writes it to `<name>.repo.yaml` with its time and the folder
     the serve ran in. The root reads it only for the folder the workspace is
     registered at, and never sends that folder from it.
   - Workspace code runs as the host's user and can print the line or write the
     file, so the host, the root and the page each check it: at most 128
     characters a value with no control or format character, 24 vault kinds, 200
     extensions and a 32 KiB regular file. Anything else reads as no report.

9. **A pending approval**, from a console root only. `approvalExpiresAt` is on
   `workspace.list` and `workspace.get` for every caller who may read them.
   `allowed.approve` on the list is true for a caller with both `admin` and
   `read` on `workspace:<name>`, since `get` gives the code and `admin` does not
   imply `read`, and is false for an integration or a delegation whatever its
   ceiling. For the same callers `workspace.get` has `approval`: `code`, `url`,
   `host`, `link` and `secondsLeft`, or null when nothing waits; anyone else gets
   no key. A gated host writes it to `<name>.approval.yaml`, paired by
   `updatedAt` as the retry file is but user-only, and unlike the others a
   failed write is tried again, since no later status may follow while it waits.

## Reading a workspace's log

`workspace.log` returns the last lines of `logs/workspaces/<name>.log`
([Logs](./serve-via-host.md#logs)), with an optional follow over the socket.
Only a root started with `--host-console` answers it; any other serve refuses
it with `not_a_host_root`. It needs `read` on `workspace-log:<name>`, a kind of
its own, so no `workspace` grant reaches a log; the root's admins pass with no
grant, and a deny on `workspace-log:<pattern>` refuses them too. In auth mode
`none` every read is allowed, and still audited. A ceiling cannot name
`workspace-log`, so a caller through an integration or a delegation never reads
a log. Each request is audited on `workspace-log:<name>` once its first reply
is sent (`handleWorkspaceLog` in `src/serve/handlers/workspace_handlers.ts`,
`hostedWorkspaceLog` in `src/libswamp/hosted_workspace/log.ts`).

A workspace's log holds its serve's records and stderr, which can include
paths and whatever the workspace printed. Reading it lets a root admin see that
output for every workspace on the host, a team's included. On a per-user host
the root admin is in practice the OS user, who can already read the file.

The payload is `name`, `lines` from 1 to 1,000 (200 when left out) and
`follow`. The reply is `name`, `lines` (each with `time`, `source`, `level` and
`message`, oldest first), `skipped` (lines that were not the host's JSON,
counted and never shown), `truncated` and `following`. These limits hold
whatever the caller asks:

- The name passes `parseWorkspaceName` before it is joined to a path.
- It reads the log only while the log's `.owner` file names the folder the
  workspace is registered with, before and after the read, so a name reused for
  another repo never shows the old one's output. A workspace that has not run
  yet has no owner and reads no lines. One whose folder the root cannot confirm,
  as while the registry cannot be read, is refused with `log_unavailable`, as is
  a log or owner that is not a regular file.
- It cuts each message at 16 KiB. The tail reads at most 2 MiB from the end of
  the log and its previous file and sends at most 512 Ki characters of
  messages (`WORKSPACE_LOG_LIMITS` in `src/serve/host/workspace_log_reader.ts`),
  since a line can run to 1 MiB; a follow reply carries what one read takes,
  about 1 MiB. `truncated` says a limit cut a message or left out lines asked
  for.
- No reply names a host path.

With `follow`, later replies carry the lines written since, from exactly where
the tail stopped; on them `truncated` only says a message was cut. A follow
sends nothing while no owner file names the workspace's folder. Lines the
log rolls away between two reads are lost. The follow reads every second. Before each send it decides
`read` on `workspace-log:<name>` again, unaudited, and reads the wanted file and
the `.owner` file; every 5 s it also reads which folder the name is registered
with, since a live serve keeps its folder when the registry moves its name. It
ends with `log_follow_ended` and a `reason` in its details:

| Reason          | When                                                               |
| --------------- | ------------------------------------------------------------------ |
| `access`        | The caller no longer holds `read`; this one denial is audited      |
| `deleted`       | The workspace is being deleted or left the registry                |
| `owner_changed` | The name now serves another folder                                 |
| `session_ended` | The server token that opened the connection has expired            |
| `lagged`        | The connection holds more than 4 MiB unsent; ask again to catch up |

A follow re-decides access at every read rather than ending at every grants
reload: it ends on any revocation, including an admins reload that builds no
policy and a time-based condition, and an unrelated reload leaves it running.
The caller ends a follow with `cancel` and its request id; closing the socket or
the session timeout ends it too. A connection holds at most 4 follows, and a
fifth is refused with `log_follow_limit`.

## Refresh

The switcher reads `workspace.list` every 30 s (`HOST_LIST_INTERVAL_MS`), which
is too slow for a console. While the tab is visible, the console reads it every
5 s (`CONSOLE_LIST_INTERVAL_MS`), and the switcher on the console shows that
list rather than reading its own. Every tick reads, since a read may never be
answered: one still unanswered when the next is sent counts as failed, and a
reply older than one already shown is dropped. A failed read keeps the last list
on screen under a notice that it could not be read just now; only a root never
read shows the error in its place. After one of its own actions it reads every
1 s until the state settles, or until 120 s pass, the host's ready deadline
(`DEFAULT_READY_TIMEOUT_MS` in `src/serve/host/supervisor.ts`), counted from the
action even while the tab is hidden. Each workspace is watched on its own, and
the fast reads last until none is left. Settled means: Suspend, stopped or not
running, or failed while wanted suspended; Resume, ready or failed; Keep
running, no longer held by its terminal; Delete, gone from the list; New
workspace, listed, and ready or failed when started. A workspace already in that
state when the action was sent, such as a failed one resumed, settles only after
a read shows it leave it (`settleWatch` in
`packages/dashboard/src/client/workspace_actions.ts`). A pushed
`workspace.watch` stream can come later if polling proves heavy.

The inspector's log follow keeps running while the tab is hidden: a quiet
log costs nothing, the host ends a follow that falls 4 MiB behind as `lagged`,
and pausing would lose lines, since a new follow starts from a fresh tail.

## Why

- **One screen, not the repo dashboard.** The root is never a user repo, so its
  repo views are always empty. The questions people bring to the root are about
  the host and its workspaces.
- **Held by from existing data.** The status file's schema is strict in every
  shipped binary
  (`src/infrastructure/persistence/hosted_workspace_status_file.ts`), and an
  attach may meet a host of another version
  ([Upgrades](./serve-via-host.md#upgrades)). A new field there would make older
  readers treat every status file as unreadable. The reason `no owner` already
  says what the field would say.
- **The retry time in a file of its own.** For the same reason as Held by, the
  status file gains no field. The retry file is a name every older reader
  passes over, and pairing it to a status write by `updatedAt` means the host
  writes it only in backoff and never has to clear it.
- **The host's facts in a file of their own.** For the same reason as the retry
  time. Unlike the status file's, its schema passes over a key it does not know,
  so the next fact the host itself knows needs no third file.
- **How the repo is set up in a third file.** The facts file speaks for one
  status write and is written from what the host holds in memory, so a host that
  restarts has nothing to say of a workspace that stays stopped. The repo file
  names the folder it is about instead of a status write, so it holds until that
  workspace reports again.
- **The root never tries the owner lock.** Holding it, even briefly, would look
  like a live owner to a second `swamp serve`
  ([A second swamp serve](./serve-via-host.md#a-second-swamp-serve)).

## Execution plan

Each item is its own issue, filed once this doc merges.

1. A gated host's root is always the host console: `--host-console` and
   `console: true`.
2. Workspace replies say who holds an attached workspace: `start`, `heldBy`,
   `changedAt` and `observedAt` in the summary, and the shared `no owner`
   constant.
3. The host console's read-only Workspaces view, after 1 and 2.
4. The console's workspace actions, after 3.
5. `host.get` and the Host view. The request can come after 1, the view after 3.
6. The console's Activity and Access views, after 3.
7. `workspace.log`.
8. The log tail in the inspector, after 3 and 7.

Items 1, 2, 5's request and 7 can be worked in parallel. Items 3 to 6 deliver
the console without logs, so the log policy blocks none of them. User journeys
that run the binary belong in `swamp-uat`.

## Open questions

1. **Should the inspector show the repo folder?** Answered: yes, to the root's
   admins only ([The host's facts](#the-hosts-facts)).
2. **Should Access edit `workspace:*` grants, or stay read-only and point to
   `swamp access`?**
