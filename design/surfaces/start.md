---
audience: maintainer
last-verified: 2026-12-11 @ 20fa2d5c7
---

# swamp start

`swamp start` gets a new user from an installed binary to an agent working on
their own task, without knowing any swamp commands. It reaches the **Behaviors**
and **Data** primitives (a first behavior and its first run, done by the agent)
and prepares the ground for the **Serve** dashboard.

## Glossary

- **Workspace**: a swamp repo `swamp start` manages, registered in
  `<config dir>/workspaces.json` (see [workspace.md](./workspace.md), which
  also covers the `swamp workspace` commands). A new one is created, with no tools enrolled,
  at `<location>/<name>`: the folder chosen on the page or with `--path`, else
  the one set with `swamp config set workspaces.dir`, else
  `<data dir>/workspaces` (`getSwampDataDir()`, so it moves with
  `SWAMP_HOME`); an imported one is an existing repo that stays where it is. A
  user can have many; each new one gets a suggested `adjective-creature` name
  (`misty-heron`) they can change before it is created, and the page shows the
  folder it will be created in as either field changes.
- **Task**: one automation task of a workspace and its pass through the flow
  (`StartSession` in code): the text, the agent chosen for it, its launches.
  A workspace holds any number; none is "current". Each is a record at
  `<workspace>/.swamp/start/tasks/<id>.json`.
- **Brief**: the task's own file the agent reads, `tasks/<date>-<slug>.md` at
  the workspace root beside the instruction files (`briefFile`, assigned once
  when the task is first saved, `-2`, `-3`… when taken). The task goes in
  verbatim, under a first line of `<!-- swamp start brief v1 -->`
  (`BRIEF_HEADER`) that tells it apart from anyone's own file, which is never
  overwritten. Task records, the per-process server records and the launcher
  stay in `.swamp/start/`.
- **Task kind**: a plain task (the default) or `swampify` (`taskKind` on the
  record). One kind serves two texts: the build brief the
  [Swampify page](./swampify.md#the-page) hands over, and the kick-off that
  "Start from your past sessions" writes. A swampify task's brief keeps the
  task's own steps instead of start's, says the workspace is the user's own
  repo, ends its context with a link to the Swampify page when the launch
  came from a page (see [the page link](#the-swampify-page-link)), and its
  launch prompt names the `swampify` skill. An edit from the start page keeps
  the kind.
- **Signals**: whether a few local folders exist, checked when status is read
  and never read inside. Example tasks that need no account lead;
  `kubeconfig` and `awsConfig` move their matching example first, and
  `gcloudAdc` has no example yet. `claudeTranscripts` (`CLAUDE_CONFIG_DIR/projects`, else
  `~/.claude/projects`) and `codexSessions` (`CODEX_HOME/sessions`, else
  `~/.codex/sessions`), the roots `@swamp/agent-sessions` reads, offer
  "Start from your past sessions" when it is
  [turned on](#start-from-your-past-sessions). An empty override counts as
  unset.
- **Harness**: an AI agent CLI, such as Claude Code or Codex.
- **Launch**: enrolling the harness, writing the brief and launcher, and opening
  the agent's terminal window.

## Flow

```
terminal:   swamp start [--workspace <name>] [--host <ip>] [--port <n>]
              ├─ sign-in check (the auth gate's own check; ungated command)
              ├─ start the server (loopback unless --host), no workspace yet
              ├─ with --workspace: open it now (claim, create if missing)
              └─ open http://127.0.0.1:<port>/dashboard/start#token=<t>
browser:    [sign in, if needed] ─▶ workspace ─▶ task ─▶ agent ─▶ trust
              ─▶ launched   (workspace: pick up, create or import one)
new window: the agent starts in the workspace and reads the brief
terminal:   swamp start stops when the page is gone (or on Ctrl-C)
```

The server stops itself after 10 minutes with no page open (60 seconds after
a launch whose page closed), and every run mints a new token, so a page from an
earlier run is dead once the process restarts. That is deliberate: `swamp
start` is a terminal command, and `--help` points supervised, always-up use at
`swamp serve host` (or `swamp dashboard` for one repo). The terminal's ready
and stop lines carry a UTC time, and a stop with no page open says how long it
waited. The page asks `/start/ping` with its token when its socket is refused
or gives up: a 401 means a newer run serves the port, and the page says it
restarted and to open the new link, instead of that it stopped. A stopped page
asks again when the tab regains focus, since a supervisor may bring the new run
up after the page gave up.
On stopping, the server waits a few seconds for open requests, then exits even
if a connection is still half-open, so a supervisor sees the process end.

Sign-in comes first: until the user is signed in the page shows only the
sign-in step, and the server refuses every workspace-changing operation (repo
init or upgrade, import, enrolling agents, launching).

Several `swamp start` processes may have one workspace open at once; nothing
locks it. Creating a workspace runs under `<data dir>/workspaces/<name>.lock`,
so two first runs never both initialise the folder. Each process that opens a
workspace writes `.swamp/start/servers/<pid>.json`, and removes it on leaving,
switching or exiting. The picker reads those records (pruning dead ones) to
note "Also open in another swamp start", and the trust screen warns that
launching would open a second agent window. Each server answers
`GET /start/ping`, a liveness probe another `swamp start` can use to confirm a
record's server is still running.

Opening a workspace that has tasks shows its **home**: every task, newest first
by when it was created (each row shows its created date and time, its agent and
how far it got), and the open task's summary — the newest one to begin with. The
page keeps which task is open in the server's memory; nothing on disk marks a
task as special. A launched task's summary shows the agent and when it was
launched, and how many behaviors and workflows the workspace holds; a task not
launched yet carries on from its own step. Its agent toggle picks which agent to
open, and **Launch Agent** reopens it without sending the task again, in the
conversation the task's launch started. Claude Code's task launch gets
`--session-id` with a fresh UUID each attempt, kept on the launch record, and
resume runs `--resume <id>`. Codex picks its own id, so resume looks for it: the
earliest interactive session (not a subagent, not `codex exec`) whose folder,
compared by real path, is the workspace and which started at or after the
launch. It reads only each session file's first line, capped at 256 KiB, from
the day folders under `$CODEX_HOME/sessions` (else `~/.codex/sessions`) from the
launch date on, at most 500 files; the id found is saved so later resumes reuse
it. Every session id must be a UUID when read and when the command is built, so
a crafted task record cannot put a flag on the agent's command line. A record
with no id (older launches) or no Codex match resumes as before: `--continue`,
`resume --last` (filtered to the folder). OpenCode keeps `--continue`; the
others open a fresh session there. A resume that fails within
`RESUME_FALLBACK_SECONDS` (10s) opens a fresh session instead, for example when
a copied command was never run. Codex starts a fresh session on its own. "Launch again", which re-sends the
task, appears only right after a launch in the same run.

A task can be closed, at any step, and reopened: `closedAt` on its record,
beside the step rather than a step of its own, so reopening returns it to
where it was and an older swamp still reads the record (rewriting it drops the
mark). The open task's summary has **Close task**; a closed task's summary
offers only **Reopen**, and the server presents a closed task on home, never
in its editor. Home lists open tasks first and closed ones under a collapsed
"Closed (n)", and opening a workspace selects the newest open task, else the
newest task. A closed task refuses edits, launches and resumes
(`task_closed`) until reopened. From the terminal,
`swamp start close <task-id>` and `swamp start reopen <task-id>` find the task
across registered workspaces (`--workspace` picks one when a copied
workspace holds the same id), converting an older workspace first as opening
it would; `swamp start status` prints each task's id. Like every other task
change, close and reopen load, change and save the record with no version
check, so a close that lands while a launch of the same task is under way
can be lost to the launch's save.

Workspaces are registered centrally in `<config dir>/workspaces.json`
(`WorkspaceRegistry`, `src/domain/workspace/`), beside `auth.json`. The
registry, not the filesystem, says which workspaces exist and where each
folder is. New workspaces are created in their location (see the glossary) and
registered as created; an existing swamp repo anywhere on disk can be
imported, which registers it where it is without moving anything.

The create form has a Name and a Location field. Both show their default as a
placeholder and an empty field uses it; Location has a Browse button when this
machine can show a folder chooser (`start.folder.pick` with purpose
`location`). As either field changes, the page asks
`start.workspace.location.check` (reads only) and shows "Creates <folder>"
under the fields, or the problem under the field it is about. The server
works the folder out, so the page never joins paths itself, and
`start.workspace.choose` runs the same checks again on the folder it creates.
The page only sends absolute or `~` folders; the server refuses a relative
one (`parent_not_absolute`) rather than resolving it against its own working
folder. `swamp start --workspace <name> --path <dir>` does the same from the
command line, where a relative `<dir>` is taken from the current folder.

The first read adopts folders already under `<data dir>/workspaces/`;
`swamp start --json` and `swamp start status` adopt in memory only, writing
nothing. Workspace locks always live in `<data dir>/workspaces/<name>.lock`,
never beside an imported repo or a workspace created in a chosen folder.

A workspace keeps every task it has had, each with its own record and brief,
so two agents can work on two tasks in one workspace without one brief
replacing the other. Opening a task changes nothing on disk. "New task in this
workspace" writes nothing until the text is saved; Cancel goes back to the
task that was open. A task's text can change until it is launched.

Workspaces from before tasks had their own records are converted the first
time `swamp start` opens them (`migrateLegacy`): the old
`.swamp/start/state.json` and each `.swamp/start/history/<id>/state.json`
become task records, a `TASK.md` that is a swamp brief moves to the task's
`tasks/` file, and the brief a filed task recorded in `brief.json` becomes its
`briefFile`. It is idempotent and safe if two processes race; an old file that
can't be read is kept (renamed `.unreadable-<time>` where something would
otherwise replace it), never deleted, and a `TASK.md` swamp didn't write is
left alone. Until a workspace is opened, `swamp start status` reads the old
files without changing them.

A workspace can be set up for several agents, like
`swamp repo init --tool x --tool y`: the agent screen picks the one that opens
and, optionally, others to set up as well (installed or not). Launch enrols the
union of the tools the workspace already has, the chosen extras and the
harness, and never removes a tool.

Inside a workspace, any installed agent can be opened without a task, and the
workspace can be set up for more agents without starting one: the "Configured
agents" panel on the resume, launched and tasks screens. An agent that
was launched in the workspace before continues its own conversation where it
can (`--continue`, `resume --last`); one that wasn't opens a fresh session.

## Start from your past sessions

This entry point is a preview, on for everyone. Its Preview chip is
`components/PreviewChip.tsx`, the same one the Agent sessions and Swampify
pages show by their headings: the word "Preview", with a tooltip saying what
it shows may change. When either transcript signal is on, the workspace
screen opens with a one-line card above the workspace list and the create
form, with the chip on its top border at the start: the Swampify icon (shared
with the dashboard sidebar through `components/nav_icons.tsx`),
"Find tasks to automate from your agent session history." and a
**Swampify!** button. The button opens the panel in place of the workspace
list, as a step of its own: the browser's Back, its **← Your workspaces**
button and Cancel close it.

While the panel is open, the screen's top changes (`PastSessionsHero`): the
chip on the left and **← Your workspaces** on the right share the first line,
then the heading "Automate what your agent keeps repeating" and the lead
"Start from your past sessions. Transform recurring chores into dependable
Swamp workflows." The back button belongs to the panel, which keeps its state,
and is portalled into the top line. The panel has no heading of its own; its
form is labelled "Start from your past sessions". It says what will be read
(transcript text on this machine, prompts and replies included), what the
workspace stores (counts, token costs and up to five short redacted excerpts
per chore) and that where
the data goes is the user's choice. Then one row each, label beside control,
for the window (7, 30, 90, 180 or 365 days, or all history; default 30, with
a note under 180, 365 and all history that a longer window takes longer to
assess), the scope (every session on this machine, until **Limit the scope**
opens a box of folders to leave out), the agent (a small card each for Claude
Code and Codex, only those whose signal is on; one not on PATH is marked and
can be picked only for **Use my own agent**) and a workspace name, prefilled
`swampify`, or `swampify-2`, `-3` when taken.

The panel's **Launch <agent>** (named for the agent picked) sends `start.swampify.kickoff` with those fields and
no text, then `start.launch` with `trustConfirmed`: the click is the trust
confirmation, as it is on the Swampify page, and the panel says so. The
server checks sign-in, the window and paths and the agent first
(`startCheckSwampifyKickoff`), so a refusal creates no workspace; then it opens
or creates the workspace and saves one swampify task with its agent chosen
(`startSaveSwampifyKickoff`). The launch lands on the launched screen, so the
agent is chosen once and Back never reaches the task editor with the kick-off
text. If the launch fails, the panel keeps the error and offers **Try again**
(launch only) or **Choose another agent**, which opens the agent screen for
the saved task. Beside it, **Use my own agent** sends the same kick-off with
`ownAgent: true`, which skips only the PATH check, then `start.handoff` (see
[Your own agent](#your-own-agent)). The window travels as `windowDays`, a
whole number from 1 to 365 or `"all"`, and is checked by the request schema
and again by `SwampifyKickoff`. Core writes the task
text (`SwampifyKickoff` in `src/domain/start/swampify_kickoff.ts`); its only
user input is the window and the excluded paths. Each path must be absolute
or start with `~`, at most 20 of 512 characters, with no quotes, backticks,
`$`, `<`, `>` or control characters, and appears only as one JSON array in a
code fence. See [swampify.md](./swampify.md#the-kick-off) for the text.

### The Swampify page link

When a swampify task is launched from a page (start's Launch, or the
Swampify page's **Launch <agent>** through the hub), the brief's `# Context` ends
with one line, `- Swampify page: <url>`, pinned by a test here and in the
swampify skill. The URL is `<origin>/dashboard/w/<workspace>/swampify`, where
the origin is the one the browser reached this server at: the checked
`Origin` of the page's WebSocket, else `http://<Host>`. `swampifyPageUrl`
rebuilds it from a parsed URL and gives none for anything but a bare http(s)
origin, since the brief is a file an agent reads. The line carries no token
and is left out when there is no address. It stays valid while that server
runs: a restart on another port leaves an old brief's link dead, and the next
launch writes a fresh one. The link works in a new tab because the start page
keeps its token for other tabs on the same origin, as a workspace page does
(see [Security](#security)).

The agent screen lists every harness swamp supports (the `--tool` values),
marking which are on PATH; only a found, launchable one can be chosen. It
selects the task's own agent, else the agent last picked for any task (the
registry's `lastAgent`, written when an agent is chosen), else the first that
can launch.

The header reads left to right: the wordmark, then a breadcrumb of
"All workspaces / <workspace>". Inside a workspace the wordmark and "All
workspaces" go back to the workspace list (asking first when unsaved task text
would be lost), and the workspace's name goes to its task list.
`swamp start status` prints the same checklist and every workspace's state.

Swamp hosts no model: it never interprets the task. The agent, guided by the
`swamp-getting-started` skill's brief entry point, turns the brief into a
behavior and a first run.

## Search behaviors

Once at least one workspace exists, the workspace list sits under two tabs:
**Workspaces** (the list as before) and **Search behaviors**. The tabs are not
shown on first run, while the New or Import form is open, or while the
past-sessions panel is open. Back from the search tab returns to the
Workspaces tab. The search panel stays mounted after its first visit, hidden
while the tabs are, so the query and results survive switching tabs, opening a
form or the past-sessions panel, and the list's refresh. Changing the
workspace pick searches again.

The panel sends `start.behaviors.search` with the CLI query syntax (free text
plus `type:`, `tag:` and `workspace:` filters) and an optional single
workspace picked from the list the screen already loaded. It searches on
submit, where an empty query lists everything up to the cap, and after a short
pause in typing when the box is not empty. Only the newest request's reply is
used: a `cancelled` reply, a stale one, and one that arrives after the screen
closes are dropped.

Results are grouped by workspace in the order the server returns them. Each
group shows the workspace name, an `untrusted` marker when the registry does
not trust it, the folder, and **Open**. Each row shows the name, type and
version, description and tags, and methods when the reply has them, which it
does only for built-in types. A footer lists skipped workspaces with the CLI
footer's wording, the number of definition files each workspace could not read,
and how many results the server's cap left out.

Open goes through `start.workspace.choose`. Because that request creates a
workspace it cannot find, Open is offered only for a workspace the screen still
lists; a group for one removed since the search reads "No longer registered".
Nothing on the panel runs a behavior.

## The guided flow

The guided flow is the default. `SWAMP_CLASSIC_FLOW=1` brings back the classic
start pages, and only the value `1` does
(`src/domain/start/guided_flow_gate.ts`); under it `swamp start` and the rest of
the CLI behave as described above. The guided flow also shows the welcome
screen for a bare `swamp`, the CLI's one-time next-step hints and empty-picker
messages; each reads the gate where it is shown, so the one variable reverts
them all.

- **Pages.** A workspace picker with search across workspaces; a problem
  screen where you describe a problem, see behaviors you may already have, or
  find what you keep asking your agent to do (Swampify, below); and a
  workspace home listing what is built and its tasks. The server sends
  `start.ui` `classic: false` only when started with the gate on, and the page
  keeps the previous pages for any other answer.
- **The agent in the page.** The launch runs in a pseudo-terminal made by the
  system `script` tool and streams over `/start/pty`; see Security. A page that
  attaches late is sent the output kept so far, then a `replayed` frame. From
  that frame on, the page reads the drawn screen for Claude Code's folder trust
  prompt: its trust banner shows only while the prompt is the question on
  screen, and **Trust this folder** sends Enter only once the screen shows Yes
  highlighted.
- **The size of the terminal in the page.** The pseudo-terminal has one size and
  every page draws at it: an agent that skips over blank cells leaves garbled
  text on a screen of any other size. A page asks for the size it fits when it
  connects, when its box changes and when its terminal gains focus. The latest
  ask wins, and a `size` frame tells every page just before the agent is
  signalled. The output kept for late pages is limited, so once some was dropped
  the next ask after a page attaches makes the agent redraw, by a brief change
  of size when the size itself is unchanged.
- **What the server reads.** For a workspace with behaviors, each status runs
  this binary's own `swamp data query` for method-summary reports (the last
  run) and Swampify items. A status never waits on it: start serves the
  rows last read while a fresh read runs, and waits at most half a second on
  a workspace's first read; the page's next poll shows what the fresh read
  found. Results stay fresh for five seconds per workspace. Today's
  pages never run it.
- **What the agent is doing.** The terminal's bar polls `start.activity` every
  five seconds, answered outside the request queue. In a trusted workspace it
  runs this binary's `swamp run history --active --json` (shared while in
  flight, cached four seconds) and returns the running, live runs with how long
  each has run on the server's clock. A question on Claude Code's screen comes
  first, whatever else is running: the page finds it by the key hint drawn last
  (`esc to cancel`) and the bar says the agent is waiting for you. Otherwise the
  bar names the newest workflow, else the newest method run, in the page's words
  for the Swampify steps and as `Running <method> on <type>` otherwise. With
  nothing running it reads the terminal: output in the last 20 seconds is the
  agent thinking; silence asks whether it is waiting for an answer. Output
  within half a second of a key press is its echo and does not count.
  The same read drives the Swampify panel's checklist until the offer is
  written: getting ready, reading your past sessions, finding what repeats,
  reading example sessions, writing up the options. Swampify's data marks a
  step done, a run in progress marks it under way with its timer, and a step
  seen running that no longer runs is done, so the next is under way.
- **Swampify in the page.** The page's kick-off adds the line
  `Run: in the swamp start page, with the user's consent`, kept only when the
  page has a terminal of its own; see [swampify](./swampify.md#the-kick-off).
  After saving the kick-off and before replying, start makes
  `@swamp/agent-sessions` available with this binary's `behavior type
  describe`, pulling it only when the type does not load. This runs outside the
  request queue, since a pull can take a minute or more, and only in a
  workspace already trusted: like any swamp command in a workspace, it can load
  the workspace's own extension code. Elsewhere the agent pulls it after the
  trust question. For the same reason, the per-status workspace query runs only
  once the workspace is trusted.
- **What stays the same without the gate.** The previous pages, their rail and
  briefs are unchanged; `start.profile.save` is refused, and the brief gains
  `# About my work` and the guided first-run steps only in the guided flow.

## Where the code lives

| Layer          | Path                                                              |
| -------------- | ----------------------------------------------------------------- |
| Domain         | `src/domain/start/` — `StartTask`, `StartSession`, harness table, brief, launcher scripts, `TerminalLauncher` and `ProcessLister` ports, terminal order, `AgentSessionFinder` port |
| Infrastructure | `start_session_file_repository.ts`, `start_server_record.ts`, `process/terminal/terminal_launcher.ts`, `process/terminal/process_list.ts`, `process/agent_sessions/codex_session_finder.ts`, `process/start_instance_probe.ts` |
| Application    | `src/libswamp/start/start.ts` (exported from `libswamp/mod.ts`)   |
| Server         | `src/serve/start/start_server.ts`, `start_behavior_search.ts` (the search reply); shares `src/serve/dashboard_assets.ts` and `src/serve/origin.ts` with `swamp serve` |
| CLI            | `src/cli/commands/start.ts`, `src/presentation/renderers/start.ts` |
| Browser        | `packages/dashboard/src/views/start/`, mounted before `SwampProvider`; `BehaviorSearch.tsx` and `behavior_search.ts` for Search behaviors |

## Security

- The server binds `127.0.0.1` on an ephemeral port unless `--host` names
  another IP address of this machine or `--port` a port. `ListenHost`
  (`src/serve/local/listen_host.ts`) takes an IP literal or `localhost`, never
  a name, so the bind, the probe and the printed URL agree.
- A non-loopback `--host` (e.g. `0.0.0.0` for a session over SSH) serves the
  page to other machines over plain HTTP: the token crosses the network in the
  clear, and anyone who can reach the address and has the link can use the
  page. Loopback stays the default, and the output warns on every run. Over SSH
  on loopback, the output names `--host 0.0.0.0`. A host firewall (the macOS
  application firewall, say) may still need to allow swamp.
- A 32-byte one-time token travels in the URL fragment, then as the
  `bearer.<token>` WebSocket subprotocol, compared in constant time and echoed
  on upgrade.
  The page keeps it in `sessionStorage` for a reload and in `localStorage`
  for other tabs on the same origin (each server's port is its own origin),
  so a link to a workspace page, such as a brief's Swampify page link, opens
  without it. A refused token is dropped from both, the `localStorage` copy
  only while it still holds that token.
- Any `Host` other than `127.0.0.1:<port>`, `localhost:<port>`, `[::1]:<port>`,
  the bound address, a `--trusted-hosts` name or, on a non-loopback bind, this
  machine's own name and routable addresses gets 421 (DNS rebinding): an
  attacker's domain can never be one of those. WebSocket upgrades pass the serve
  Origin allowlist with the same trusted names.
  The 421 body names the refused host and the fix: `To allow it, start swamp
  start with --trusted-hosts <host>` (`swamp dashboard` when the hub serves
  it). The host is echoed lower-cased with its port dropped, and only when it
  is a host name or bracketed IPv6 address of at most 255 characters; any
  other Host gets a body that echoes nothing from it. The terminal running the
  server warns once per refused host with the same text, remembering at most
  32 hosts before one last warning that it stops. The per-repo dashboard
  children answer the same way without the hint, since only the hub reaches
  them.
  A single-label machine name is resolved through the client's search domain,
  so on a network whose DNS someone else controls, open the page by address.
- Each server record (`.swamp/start/servers/<pid>.json`) names the address the
  page listens on. Another `swamp start` pings it only if it is loopback or one
  of this machine's interface addresses; any other record is treated as gone,
  since one planted in an imported workspace could otherwise aim the probe
  anywhere.
- Only the `start.*` messages exist. The API key never leaves the CLI process:
  sign-in events are projected to a whitelist before they reach the browser.
- Nothing the user typed as a task reaches a shell. The launcher holds only
  fixed text and paths, single-quoted (POSIX) or double-quoted with `%` doubled
  (`cmd`). Paths are quoted because an imported workspace's folder is chosen by
  the user, not only by Swamp.
- The page URL, with the token, is passed to the OS browser opener (`open`,
  `xdg-open`, `rundll32`), so on a shared machine it is briefly visible in the
  process list. The token only reaches a loopback server owned by the same
  process.
- Trust confirmations are recorded in `workspaces.json` (the config dir) as
  each workspace's `trustedAt`, never read from the workspace: an imported
  repo can ship any task record it likes. Launch records it; resume and
  opening an agent refuse with `trust_required` until the workspace has one
  or the request carries `trustConfirmed`.
- Writes under `.swamp/start/` and `tasks/` refuse a symlinked folder
  (`unsafe_path`); the launcher, task records and briefs are written to a
  temporary file and renamed into place. A brief path is checked against
  `^tasks/[a-z0-9][a-z0-9-]*\.md$` before it reaches a file path or a
  launch prompt, so nothing read from disk can leave `tasks/` or carry
  quoting characters.
- Under `swamp dashboard` the token reaches no `start.*` message. The one
  start action it can take is the hub's `swampify.launch` (`startLaunchTask`):
  it saves a swampify task in the repo that dashboard serves and launches it,
  through the same sign-in, PATH, brief and trust checks as Launch, and needs
  `trustConfirmed`.
- `GET /start/ping` reports liveness only; it carries no workspace or
  account data.
- `start.behaviors.search` runs the
  [cross-workspace search](../enablers/cross-workspace-behavior-search.md)
  over the user's own registry, with the trust of `swamp behavior search
  --all-workspaces`: no per-workspace access checks. It reads other
  workspaces only through the bounded, YAML-only scan, and opens no repo
  context and loads no extensions. It needs sign-in on every request but runs
  outside the command queue, so a slow scan never holds up a launch. A newer
  search on a socket cancels that socket's older one, and closing the socket
  or shutting down cancels it as well, and a cancelled search's scans stop at
  the next file. Shutdown waits for it before closing the behavior index. The
  index is opened with a busy timeout of 0, so another process holding its
  write lock never stalls the page: the search still reads rows, and drops the
  writes it cannot make. The reply returns definition text unescaped, caps results at
  500, and carries the total. The page renders every value from a definition
  as text: never HTML or markdown, and no link or image source is built from
  one. Results are data, never instructions to a launched agent: no result
  text reaches a task, brief or launch prompt.
  `swamp dashboard` never reaches it, since its start socket answers 404.
- Swamp passes folder trust to a harness only through a documented mechanism
  (Cursor's `--trust`, Codex's `-c projects={"<ws>"={trust_level="trusted"}}`,
  an inline table because Codex splits a `-c` key at every dot, quoted or
  not, and an untrusted folder runs read-only). For Claude Code it explains the
  dialog; it never edits another tool's state.
- Trusted, Codex runs its commands in a sandbox that writes only inside the
  workspace and keeps the workspace's `.agents`, `.git` and `.codex`
  read-only. swamp writes outside that: its data folder (`SWAMP_HOME`, else
  `~/.swamp`: the embedded Deno runtime, the bundler's cache, other caches)
  and its config folder (sign-in refresh, telemetry), and extension pull
  installs Codex skills under `.agents/skills`. So a launch, open or resume of
  Codex passes each as `--add-dir <folder>`, on Windows too.
  **This is a deliberate hole in Codex's sandbox.** The data folder holds every
  other start workspace, with its `.codex` and `.git`, and the embedded Deno
  runtime and caches that swamp runs outside any sandbox. A prompt-injected
  agent can plant a `.codex/config.toml` that turns the sandbox off for the next
  launch into another workspace, a git hook, or a replaced runtime that runs on
  the next swamp command. The current workspace's own `.codex` and `.git` stay
  read-only on Linux, where Codex guards them for its working folder whatever
  the roots; macOS and Windows are unchecked. The alternative, passing only
  `.agents` and extracting the runtime before launch, makes Codex ask for
  approval whenever swamp writes elsewhere under its folders. Start creates `.agents` first, since Codex ignores a folder
  that does not exist, and leaves out a symlinked one, which would open its
  target instead. Network access stays as the user's Codex has it, so a
  registry call still asks for approval in the default mode. Whether Codex's
  Windows sandbox guards `.agents` the same way is unchecked; the extra
  folder is harmless either way. Claude Code needs none of this: its sandbox
  is off by default and `swamp repo init` does not turn it on.

### The terminal in the page

`/start/pty` hands the page a shell running as this user, so it is narrower
than the start socket. It is offered only in the guided flow with no landing
repo, and only to a page that may hold it; it needs the start token either
way. On Windows the agent opens in a new window instead.

Each page connection is classified from the TCP peer, never the Host header,
which the client chooses (`src/domain/start/page_connection.ts`):

- **local**: a loopback peer with no `--trusted-hosts`. It holds the terminal
  with a loopback Origin, as before. With `--trusted-hosts` a proxy on this
  machine makes every visitor's peer loopback, so no peer counts as local.
- **remote over HTTPS**: start serves its own certificate (`--cert-file`,
  `--key-file`, hidden from help), or a trusted proxy name arrives with an
  `https://` page Origin. The page signs in first.
- **remote over plain HTTP**: anything else. No sign-in is asked and no
  terminal is offered: `/start/pty` answers 404 and launches run outside the
  page, as before: a window on this machine behind a proxy, a command to copy
  on a bind off it.

**Signing in from another machine.** Only a page over HTTPS from elsewhere is
asked to sign in, through the swamp-club device grant with the CLI's client,
so start registers no OAuth client of its own
(`src/libswamp/start/browser_sign_in.ts`). The page shows the code; once it
is approved, start reads the account behind the device session
(`/api/auth/get-session` with the session as a bearer), signs that session out
at once, and compares the account id, never the username, with the account
this machine is signed in as (`whoami` with its own key). A collective key has
no person to match, so it refuses everyone. A match opens a session held in
memory, ended by twelve idle hours or by the process ending, and sets a
`HttpOnly`, `Secure`, `SameSite=Strict` cookie named for the port. Until then
`/start/ws` and `/start/pty` answer 401 to an HTTPS page. Behind a proxy that
holds for browsers, which always send their Origin: a client that sends none,
or an `http://` one, is classed plain HTTP, so the page token alone opens the
start socket, as before this change, and it never gets the terminal. Each request on a signed-in page's
socket, and each key typed in its terminal, counts as use. Every new socket
re-checks that the session's account is still this machine's, which is looked
up at most every five minutes and kept as last known through an outage; a
sweep each minute closes the sockets of a session that has idled out or whose
account no longer matches, with close code 4401. A code still being polled
survives a network error; only swamp-club's refusal ends it. Signing this machine in
from the page (`start.signin`) is refused to any page but a local one while
browser sign-in is on: whoever signs the machine in decides whose account a
browser must match. The sign-in routes
(`/start/auth/status`, `begin`, `poll`) need the start token in a header, so
another site cannot drive one; at most eight codes wait at once.

A signed-in page holds the terminal and accepts this server's own and trusted
names as Origin; every other page's launches use the window launcher, so an
agent never starts in a terminal its page cannot reach. The account match is
the lock: how a connection is classified only decides whether to ask.

The pseudo-terminal's device path is written to a private temporary folder per
session, never the workspace, where an imported repo could plant a link for
`tty >` to follow; it is read only from a regular file and only as far as a
device path's length.

## Your own agent

**Use my own agent** sits beside the launch button on the agent step, the
kick-off panel and the [Swampify page](./swampify.md#the-page). It saves the
task's brief as a launch does, through the same sign-in, brief and enrolment
steps (`startHandOff`, sharing `prepareBrief` with `startLaunch`), and opens
nothing. It records no launch and no trust, and the agent need not be on PATH
(`startChooseHarness` with `ownAgent`), since another agent app reads the
brief. The page shows the prompt with a Copy button and the steps to use it,
copying nothing until the person clicks Copy; the status carries it as
`ownAgentPrompt`. A copy icon sits in the prompt's corner. Below it a third step and **Open the
dashboard** (**Open Swampify** for a swampify task) say to head there once
their agent is running:

`Read the brief at <absolute brief path> and follow it. If the <skill> skill isn't loaded, read <skills folder>/<skill>/SKILL.md in the workspace the brief names.`

The brief path is its only user input, and a path that could start a new line
is refused (`ownAgentPrompt` in `src/domain/start/harness.ts`). The skill is
`swampify` for a swampify task, under `.claude/skills`, where the
agent-sessions pull always writes; otherwise `swamp-getting-started`, in the
skills folder of the agent the task was enrolled for. The start server
presents a handed-off task as the `handed_off` screen until it is launched.
It offers no launch. Its Back is the browser's Back.

Back returns to the screen the person came from. The start server marks a
launch step it reached other than from the task's own editor with
`reachedFrom`: `kickoff` for the kick-off panel, where Back leaves the
workspace and reopens the panel with the choices it sent, and `home` for a
task opened from the workspace's home at its agent step, where Back returns
home. From the hand-off screen Back otherwise returns to the agent step
(`start.handoff.leave`). A kick-off's Task step in the rail is not a link.

After a launch that opened a window, the launched screen shows **Open the
dashboard** and goes there after 20 seconds unless the person chooses **Stay
on this page** or opens the prompt. For a swampify task that link, and the
hand-off's, go to the workspace's Swampify page and say **Open Swampify**: the
first assessment lands there, and the page waits for it.
Nothing opened, so the server ends as it would before a launch, and copying
the prompt never reports the agent as running. With the key from
`SWAMP_API_KEY`, the page notes that the agent needs it too.

When a launch opens no terminal, the launched screen says so and shows the
same prompt and steps, not a terminal command; "Window didn't appear?" reveals
them too.

## Harnesses

The launch prompt names the task's brief:
`Read tasks/<date>-<slug>.md and use the swamp-getting-started skill.` A
swampify task names the `swampify` skill instead.

| Harness     | Binary         | Trust   | Launchable |
| ----------- | -------------- | ------- | ---------- |
| Claude Code | `claude`       | dialog  | yes        |
| Codex       | `codex`        | passed  | yes        |
| Cursor      | `cursor-agent` | passed  | yes        |
| OpenCode    | `opencode`     | unknown | yes        |
| Copilot     | `copilot`      | unknown | yes        |
| Kiro        | `kiro-cli`     | unknown | yes        |
| Pi          | `pi`           | unknown | yes        |
| Amp         | `amp`          | unknown | no         |
| Antigravity | `agy`          | unknown | no         |

Windows opens with Windows Terminal (`wt.exe`) or `cmd start`. Linux, when a
display is set, tries in order: `$TERMINAL` (with that terminal's own flag when
it is one listed here, else `-e`), the terminal `swamp start` runs in,
`xdg-terminal-exec`, terminals the user has open (newest first),
`x-terminal-emulator`, then `ptyxis`, `kgx`, `gnome-terminal`, `konsole`,
`xfce4-terminal`, `ghostty`, `kitty`, `alacritty`, `wezterm` and `foot`. macOS
tries the terminal `swamp start` runs in and open ones (Terminal.app and
Ghostty, the two checked), then the default application for `.command` files.
The running and open terminals come from the user's own processes: `/proc` on
Linux, `ps -x` on macOS; only executable names are read, and a terminal found
there is still run from `PATH`. Over SSH, on a non-loopback `--host` (the
browser is on another machine, so a window here would go unseen), or when
nothing opens, the page shows the prompt for your own agent; **Browse…** is
hidden in the same cases. A launch that opens no window records each terminal tried and why it
failed (not found, exited with an error, couldn't start), or why none could be
tried: inside a toolbox or distrobox container (`/run/.containerenv` or
`/run/.toolboxenv`), no display, SSH, or a remote page. The page shows that in
one line under the prompt, says "Still couldn't open a terminal" when a
retry fails again, and the terminal running `swamp start` logs it at warning
level.

## Not in phase 1

No method runs by Swamp, no credentials in the browser, no Git, no shared
datastore, no change to repo resolution or the harness allowlists. A workspace's
dashboard is the [local dashboard](./local-dashboard.md): the start server also
serves it, and "Open dashboard" leads there once a workspace is open.
