---
audience: extension-author, operator, maintainer
last-verified: 2026-11-04 @ 4d796d10
---

# Swamp apps

An app is a React application a viewer opens at `/apps/<name>`, behind the
dashboard's sign-in. It ships in an [extension](../primitives/extensions.md) or
is built in a repo's `extensions/apps/` folder. `/apps` lists the enabled apps
the viewer may open; managing them stays in the dashboard. An app reaches
[serve](../primitives/serve.md) through a connection the dashboard opens for it,
and it gets
the dashboard's theme, shadcn components and d3 chart examples.

`/apps` pages are the dashboard's bundle in a layout without its chrome, so they
share its sign-in and broker. Hosting them apart from the dashboard
changes nothing about the sandbox: the iframe stays, because app code on the
session's origin could act as whoever is signed in.
The apps header, which the dashboard owns outside the sandbox, links back to
the dashboard page the viewer came from (or the dashboard's home when that is
unknown), and its Apps logo to the list of apps.

## Why this shape

App code is untrusted, because anyone can publish it. Dashboard pages share an
origin with the session cookie, so a page on that origin could act as whoever
is logged in, admins included. An app therefore runs in a sandboxed iframe with
an opaque origin. The dashboard opens each app's connection to serve, a socket
of its own on the viewer's session, and a broker in the dashboard is the only
way to it.

An app's effective access is the viewer's grants intersected with the app's
capabilities. Serve applies grants to every request as usual. The broker applies
capabilities, and it runs in the dashboard's realm, out of the app's reach.

## Packaging

An app is a folder with an `app.yaml`:

```yaml
name: "@acme/cost"
title: Cost
entry: dist/index.html
bridge: 1
capabilities: [runs:read, data:read, health:read]
run: ["@acme/nightly-report"]
methods:
  - behavior: cost-report # `model:` is a synonym
    type: "@acme/cost-report"
    methods: [refresh]
  - type: "@acme/cost-agent" # no behavior: every behavior of this type
    methods: [run]
```

An extension lists app folders under `apps:` in its manifest, resolved from
`extensions/apps/` like any typed key (or from the manifest's folder under
`paths.base: manifest`). Push packages
`app.yaml` and the folder holding the entry, never the app's sources
(`readAppBundle`, `src/domain/extensions/extension_app_bundle.ts`). Its name must
use the extension's collective. The build may hold only files serve will answer
for, and no symlinks. That scan is a static check, and the sandbox is the control.

The build inlines what the app imports at runtime, so push audits that like an
import (`readAppDependencies`, `src/domain/extensions/app_dependencies.ts`). The
shipped set is the closure of the app's `dependencies`, `optionalDependencies`
and `peerDependencies` as `bun.lock` resolves them, leaving out the platform
modules swamp serves (`PLATFORM_PACKAGES`, which mirrors `PLATFORM_MODULES`)
and anything reached only through them. Every package in it goes through the OSV
and npm trust checks at its locked version, with no package budget and apart
from the extension's shared 50-package cap. Every other locked package is
build-only and gets the lock checks alone. Push refuses an app, whether the
package is shipped or build-only, with no `package.json`, no `bun.lock`, another
package manager's lockfile, a lock entry not fetched from the default npm
registry with an integrity hash (git, URL, file, link, workspace, another
registry), `overrides`, `resolutions`, `trustedDependencies`,
`patchedDependencies` or `workspaces`, a package declared at two specs, or a
lock that does not satisfy `package.json`. Vite also bundles `devDependencies`
the code imports, and nothing ties `dist/` to the lock, so the audit is hygiene
for honest publishers; the sandbox is the control.

Apps are found in `extensions/apps/` in the repo, in mounted extension sources and in pulled
extensions (`FilesystemAppCatalog`). The first one found wins, in that order. An
approval follows the name, so a pulled app must sit at
`<extension>/apps/<folder>/`, its extension must be at the path its manifest's name
gives, the manifest must list it, and the name must use that collective. An
extension nested at `<extension>/apps/` installs only while its parent ships no
apps, so a folder of its with an `app.yaml` resolves to a parent that lists none
and is refused. An
extension's `files/` is written verbatim, so at most it can pass as another
extension of its own collective. It never reaches another collective's names.

## Serving

`app.launch` returns `/app-files/<launch-token>/<file>`. The token is signed, not
stored: an app name, an expiry 8 hours out, and a stamp
of the approval it was made under, with HMAC-SHA256 over them, in base64url.
Under serve the key is `serve-app-launch-key` in the encrypted control-plane
vault, so a token made on one instance opens on any other sharing the control
plane; the local dashboard's child makes a key when it starts, so its launches
die with it. A revoke deletes nothing: the approval is checked on every file, and
a token from an earlier approval never matches a new one. A single launch cannot
be revoked; it lasts until it expires or the approval changes.

`serveAppRoute` (`src/serve/app_assets.ts`) serves only the entry's folder, and
checks the approval on every file. A missing file is a 404, never a page from the
dashboard. A path whose segment does not have a token's shape is refused before
any work; a token that is expired, forged or for another approval gets the same
404. Checking one costs an HMAC and no store read, so the route needs no
per-address limit. Every response from this route, refusals included, carries
`appResponseHeaders`
(`packages/app-sdk/headers.ts`):

- `sandbox` (`APP_SANDBOX`: `allow-scripts allow-forms allow-popups
  allow-popups-to-escape-sandbox`) is in the CSP, not only on the iframe, so an
  app URL opened in its own tab stays off the serve origin. The dashboard's iframe
  uses the same constant, since browsers apply the intersection.
  `allow-same-origin`, `allow-top-navigation`, `allow-modals` and
  `allow-downloads` are never set; see [Downloads](#downloads).
- `allow-forms` is there only so `submit` events fire: a sandbox without it drops
  a submission before the event, so an app's `<form onSubmit>` never runs.
  `form-action 'none'` blocks every real submission, so forms add no way out of
  the frame that `connect-src` does not already give.
- `allow-popups` lets a click open a link in a new tab, e.g. an email thread or
  a calendar event, and `allow-popups-to-escape-sandbox` lets that tab load as
  an ordinary page rather than inheriting the sandbox. Popup blockers still
  require a user gesture. It adds no egress (`connect-src https:` already
  allows any https request). The cost is that an approved app could open a
  lookalike page in a new tab, which is one reason apps need operator approval.
  The popup keeps its opener; Chromium refuses its navigating the dashboard's
  tab, and dashboard documents send `Cross-Origin-Opener-Policy: same-origin`,
  which cuts the opener in every browser. App files and the platform do not.
- `script-src` is the app's own path, so a page of the app runs only the shipped
  bundle. A frame can still navigate itself elsewhere, which is why the dashboard
  gives one port per document and disconnects a built app that loads twice.
- `connect-src https: wss:` lets an app call external sites.
- `media-src` allows the app's files, the platform, `https:`, `blob:` and
  `data:`: recordings play from a `blob:` URL and clips a behavior returns from
  `data:`. `https:` adds no egress beyond `connect-src` and `img-src`, and it
  lets an audio element play remote sources that send no CORS headers.
- `Access-Control-Allow-Origin: *` is required, because a frame's module scripts
  and fonts are CORS fetches from an opaque origin. Launch tokens cannot be forged, and
  no other serve route sends a CORS header.

The route reads no credentials. A frame's document request does carry the session
cookie, because its navigation starts on the dashboard. Subresources, sockets and
`fetch` from the frame do not.

An iframe load cannot send the hub's token, so the hub forwards
`/w/<workspace>/app-files/<launch-token>/…` without one, to a child that is
already running, and the launch token is the credential.

`serveAppPaths` answers `/app-platform/` and `/app-files/` in a serve whose
dashboard is on, or that a [host](serve-workspaces.md) runs as a workspace,
whose pages come from the root. A serve with neither answers both with 404.
The policy names the app's files at the path the browser loads them from: the
hub sends it in `x-swamp-app-base`, and a serve behind `--trust-proxy` (a
host's workspaces always are) adds the first `X-Forwarded-Prefix` entry to
`/app-files/`. A prefix that is not plain `/segment` parts, or is over 256
characters, is left out. The platform source stays at the host's root, where a
frame's absolute `/app-platform/` imports go.

## Direct access to serve

`connect-src` lets an app try to reach serve itself over TLS. A sandboxed frame
sends `Origin: null`, which `validateOrigin` refuses because it does not parse.
That covers every socket upgrade in every auth mode, and no-auth HTTP. Serve sends
no CORS headers, so a frame cannot read other replies, and the frame has no
cookie and no token.

## The bridge

The SDK posts `swamp-app-ready` to its parent. The dashboard checks the message
came from that frame and answers with a `MessagePort`. The port carries ordinary
serve frames plus control messages for theme, navigation, connection state,
visibility and health (`packages/app-sdk/bridge.ts`). It is versioned, and it is
the only contract between an app and swamp, so apps stay independent of the
dashboard's React version.

Apps use `SwampClient` from `packages/client` on a `BridgeTransport`.
`useSwamp()` adds React state. A window connects once, because a second request
would make the host close the first port and StrictMode mounts twice.

### Links

`init` carries `path`, the part of the address after the app's name, and
`pageUrl`, the app's root page on the dashboard as an absolute URL
(`/apps/<name>`, or `/apps/w/<workspace>/<name>` on the local dashboard). The
sandbox stops an app reading its parent's address, and its own frame's address
(`/app-files/<token>/…`) loads the files without a bridge, so a link carrying
it opens a page that cannot start.

`pageUrl` is a full URL because a dev launch runs on its own loopback origin,
where a bare path would resolve against the dev server. It tells a built app
nothing new: a built frame loads from the dashboard's origin, under the
workspace's `/w/<workspace>/` prefix on the local dashboard.

`appLink()` and `useAppLink()` give a link `href` (the page URL plus the path)
and `onClick`. A plain left click is prevented and sent as `navigate`. A click
with a modifier key, or a middle click (which fires `auxclick`, not `click`),
is the browser's: `allow-popups-to-escape-sandbox` opens the dashboard page in a
new top-level tab, where the dashboard starts the app on that path. Opening the
tab from a bridge message instead would not be a user gesture, so popup
blockers would stop it, and hover and Copy link would still show the wrong
address. A link refuses a path with a query or fragment, which the dashboard
drops on reload. A plain click on such an `href` that no handler prevents loads
the dashboard inside the frame, opaque-origin and refused by serve, and the
frame guard disconnects it as a page the app left.

### History

A move adds a history entry, so browser Back and Forward step between an app's
views. `navigate(path, { replace: true })` overwrites the entry instead, for a
redirect or a fixed-up address that Back should not return to. On Back or
Forward the dashboard sends the app a `path` message; `useSwamp().path` follows
it, so an app that renders from `path` needs nothing more, and one that keeps its
view in its own state drifts from the address bar. The broker answers a path
outside the app with the host's current path, so the app's view snaps back. A
move inside the 250 ms rate limit waits for the gap to end and is then made, as
the latest held move, pushing if any move it stands for pushed; a redirect right
after a push therefore lands as a replace instead of bouncing, and a Back or
Forward in between drops it. Moves replaced the
history entry before platform 1.14; every app on major 1 now pushes.

### Unsaved changes

`useUnsavedChanges(unsaved)` reports changes a move would lose. The sandbox has
no `allow-modals`, so a frame's own `beforeunload` is never shown; the dashboard
asks instead, as `navigation-guard` in `init` says it will. While any mounted
caller passes true, the apps area:

- holds a top-level `beforeunload`, for reload, tab close and the Dashboard link.
  Browsers ask only after a click or key press in the page (one inside the app's
  frame counts, since activation reaches its ancestors) and write the prompt
  themselves; this is best effort, never a promise.
- asks Stay or Leave in its own dialog before Back, Forward or its own links. A
  popstate cannot be cancelled, so `LeaveGuard`
  (`packages/dashboard/src/apps/leave_guard.ts`) stamps each entry it writes
  with its position, steps back to the entry it left, and replays the move on
  Leave. An entry it did not write is followed without asking.
- never asks about the app's own `navigate`, which the app chose.

The broker passes the state on only when it changes and clears it when it closes,
so a frame that left, was replaced or was unmounted cannot hold the guard. An app
can keep asking for the whole session; Leave always goes in one click, and only
the host opens the dialog.

`AppBroker` (`packages/dashboard/src/apps/broker.ts`):

- Refuses a frame no capability allows.
- Forwards a `cancel` only for a request that app issued, and ends that request.
  Serve treats a `cancel` carrying a run id as cancelling that run. A `cancel` of
  a request stops following it; the run goes on.
- Sends each request as `app:<n>`, never under the app's id, and returns the
  reply under the app's id: serve cancels a run when a `cancel` names its id and
  no request has it, so an app's id must never be a run's.
- Uses a socket of its own, opened when the app gets its port and closed with the
  broker, so serve's limits (100 requests, 8 `data.subscribe` streams) bound that
  app alone, and serve's `too_many_requests` reaches it unchanged.
- Keeps `withLifecycleGraph` on a `model.get`: the graph is the behavior type's
  declaration, which `catalog:read` already covers.
- Drops `withDefinition` from a `model.get` or `workflow.get`. An app acts as its
  viewer, so one approved only to read would otherwise see the vault names and
  keys a viewer who may write sees. Serve also gives a request sent as `app:<n>`
  no definition, for a page older than this rule, so the prefix stays.
- Sends `HTTP_REQUEST_TYPES` over the HTTP route.
- Holds what an app sends before its socket opens, or while it reconnects
  (`AppConnection`), and sends it in order once the socket opens. The port is
  handed over at once, so the app has its theme and session while the dashboard
  restores sign-in. A held request fails as `disconnected` after 30 s, and at
  most 100 wait (serve's per-socket limit); the next is `too_many_requests`. A
  sign-out or new credentials fail every held request at once: cookie sessions
  all present an empty token, so the next session may be another viewer.
- Fails in-flight requests when the socket goes, since the bridge stays open and
  serve may already have acted on them.
- Shares the dashboard's one health stream. A token gets 10.
- Sends only the fields an app may choose on a run, so it cannot skip checks or
  claim locks, and tags the run with `swamp.app`.
- Records audio for an app granted `microphone` (see [Audio](#audio)).
- Copies text for an app granted `clipboard:write` (see [Clipboard](#clipboard)).
- Starts downloads for an app granted `downloads:write` (see
  [Downloads](#downloads)).
- Sends a file request on as only the checked path, or the app's own patterns
  (see [Repository files](#repository-files)).
- Passes `replace` on a move, holds one inside the rate limit until the gap
  ends, and answers a path outside the app with the host's path (see
  [History](#history)).
- Passes unsaved changes on when they change, and clears them on close (see
  [Unsaved changes](#unsaved-changes)).
- Closing closes the socket, which ends what was in flight.

## Capabilities

| Capability | Allows |
| --- | --- |
| `runs:read` | `workflow.run.search`, `workflow.run.summary`, `model.usage.summary`, history reads, `run.attach` |
| `data:read` | `data.get`, `data.query`, `data.search`, `data.versions`, `model.lifecycle.history`, `model.output.search` |
| `catalog:read` | `workflow.search`, `workflow.get`, `model.search`, `model.get` |
| `health:read` | The shared health stream, its workers only with `workers:read` |
| `workers:read` | `worker.list`, and the workers in the health stream |
| `federation:read` | `federation.member.list`, `federation.member.get`; see below |
| `microphone` | No request: the dashboard records for the app; see [Audio](#audio) |
| `files:read` | `file.read` and `file.list`, for paths its `files:` patterns match; see [Repository files](#repository-files) |
| `clipboard:write` | No request: the dashboard copies text for the app; see [Clipboard](#clipboard) |
| `downloads:write` | No request: the dashboard downloads a file for the app; see [Downloads](#downloads) |
| `run:` list | `workflow.run` for the named workflows |
| `methods:` list | `model.method.run` of the listed method names, on the named behaviors (or, with no behavior, on any behavior), of the named type |

Anything else is refused by default, so a new request type stays denied until someone adds it
(`packages/app-sdk/capabilities.ts`). Read scopes are coarse because `data.query`
takes free-form expressions.

`federation:read` reads a federation hub's live member view (last check-in and
runtime facts per instance); member history comes from `data:read` on
`swamp/serve-member`. The viewer still needs `read` on `access:swamp/federation`,
and a serve that is not a hub refuses the requests as unknown. It was added
behind an experimental gate in platform 1.5 and is an ordinary read from 1.6, so
an app that names it declares `platform: "1.6"`; `GATED_APP_READ_CAPABILITIES`
stays exported, empty, so the surface only adds.

Serve evaluates expressions in run inputs as the viewer, which would reach past
the app's capabilities. The broker always sends `literalInputs` on a method run,
and refuses a workflow run whose inputs hold `${{`.

A method's type is pinned, because a listed name could otherwise be a
`command/shell` behavior that runs anything. The broker sends `expectedType` from
the grant, never from the app, and serve refuses a run whose behavior has another
type (`method_type_mismatch`). A behavior may appear once in `methods:`, and each
entry must list the methods it may run: any other is refused with
`app_capability_denied`, so an app given a behavior's `set_item` cannot call its
`delete`. The method lists are part of the capability key, so changing one sends
the app back for review. An app that
sends `typeArg` makes a direct run: the type must be the pinned one, and the run
may create the behavior or set its global arguments only where the viewer has
`write` on it.

An entry with no behavior (platform 1.10) grants its methods on every behavior of
its type, so a published app can act on behaviors whose names it cannot know.
Each type has at most one such entry. `methodRunTypes` chooses for both the
decision and the broker: an entry naming the requested behavior decides alone;
otherwise every type-wide entry that lists the method (only the `typeArg`'s own,
on a direct run) contributes its type. `expectedType` is then one type or a set,
and serve refuses a behavior whose type is outside it. A named entry never
narrows a type-wide entry of the same type: a request by id, or for a name the
app does not list, takes the type-wide entry. A type-wide entry also covers
behaviors the app creates by a direct run, with the viewer's `write`. Its
capability key tuple carries `null` for the behavior, which no named entry can
produce, so the keys of named entries, and the approvals stored under them, are
unchanged.

`run.attach` follows a run's live events, which history reads already expose
once the run ends. Serve still requires the viewer's own `run` grant on the
workflow, and `read` on it for a run the viewer neither started nor resumed. The
broker never passes on a `cancel` naming a run, so following a run can never
stop it. `run.attached` carries a payload but opens the stream, so neither the
broker nor the client treats it as the end of the request.

Apps can reach external sites, so an app can send anything it may read to any
server. Capabilities decide what an app can read, not where that data goes. The
approval output says so. Calls that need an API key belong in a behavior, because
a key in a bundle is readable.

## Audio

An app's frame has an opaque origin, which cannot hold a microphone grant, and
`allow-same-origin` is never set, so the dashboard records for the app. The
broker owns a `HostRecorder` (`packages/dashboard/src/apps/host_recorder.ts`)
that calls `getUserMedia` and `MediaRecorder` on the dashboard's document, and
the frame carries no `allow` attribute.

- The host's `init` lists `features: ["audio-record"]`; an older dashboard sends
  none, so the SDK reports recording unsupported at once.
- The app sends `audio-record-start` and `audio-record-stop`; `isAppMessage`
  bounds the id, `maxSeconds` and `mimeType` before the broker reads them. The
  host answers with `audio-record-state` (`requesting`, `recording` with a level,
  `denied`, `unsupported`, `error`) and one `audio-record-result` whose bytes are
  transferred, not copied.
- A start from an app without `microphone` is `denied`, and the microphone is
  never asked for. The browser prompts on the first recording, never on load or
  approval. Its grant belongs to the dashboard's origin, so it covers every app
  granted `microphone`; the browser's own in-use indicator is the signal, and the
  app draws its recording UI. No user gesture is needed, so an approved app can
  record whenever it is open.
- One recording per app, at about 32 kbps, capped at `AUDIO_MAX_SECONDS` (300)
  and `AUDIO_MAX_BYTES` (4 MiB, checked per 250 ms chunk, so it may overshoot by
  one chunk); `maxSeconds` may shorten, never lengthen. A ceiling, `stop`, or the
  dashboard going hidden ends a recording and delivers it. The broker closing (a
  frame reload, or the 60-second app list re-read after a revoke) ends it
  without delivery. Every end releases the microphone, so the browser's
  indicator goes off between recordings.
- Recording needs a secure context: serve on TLS, or the loopback local
  dashboard.

A clip reaches a behavior as base64 in a method input, and the behavior writes
it with `createFileWriter`. There is no streaming and no upload path.

## Clipboard

The frame's opaque origin cannot use the Clipboard API, so the dashboard copies
for the app with its own `copyText`
(`packages/dashboard/src/components/clipboard.ts`). The broker takes a
`HostClipboard` (`packages/dashboard/src/apps/host_clipboard.ts`); the frame
still carries no `allow` attribute.

- The host's `init` lists `features: ["clipboard-write"]`; an older dashboard
  sends none, so the SDK rejects a copy as `unsupported` at once.
- The app sends `clipboard-write` with an id and the text; the host answers one
  `clipboard-write-result` with an `outcome`: `copied`, `denied`, `no_action`,
  `too_large` or `failed`. `decideClipboardWrite`
  (`packages/app-sdk/clipboard.ts`) decides for the broker and the mock host
  alike.
- A copy needs a person's click or key press in that app. A click in a frame
  activates its ancestors, so the dashboard reads its own
  `navigator.userActivation.isActive`, and requires the app's frame to be the
  dashboard's focused element, so a click elsewhere on the dashboard does not
  count. Both are read when the request arrives. A token from the app would
  prove nothing, since the app writes its own messages. A browser without
  `userActivation` refuses an unactivated write itself. Chromium does not:
  it writes without activation, so the broker's check is the gate.
- Activation lasts about five seconds and a write does not use it up, so one
  click allows a few copies in that time, each still needing focus in the frame.
- Text only, at most `CLIPBOARD_MAX_CHARS` (1,048,576 UTF-16 code units); a
  longer copy is `too_large` and nothing is written. Reading the clipboard is not
  offered.
- The app chooses the text, so what it copies can differ from what it shows;
  the approval says so.
- Loopback http and TLS serve use the Clipboard API. Plain-http serve on another
  host falls back to a selected textarea and the copy command, which takes focus;
  the dashboard hands it back to the frame. A refused write is `failed`.

## Downloads

The sandbox blocks a download started in the frame, and `allow-downloads` would
let any approved app start one without a click or a capability that says so. So
the app hands the file to the dashboard, which starts the download from its own
document (`packages/dashboard/src/components/download.ts`). The capability is
`downloads:write`, not `files:save`, because `files:read` means repository files.

- The host's `init` lists `features: ["download"]`; an older dashboard sends
  none, so the SDK rejects a save as `unsupported` at once.
- The app sends `download` with an id, a name and the bytes; the host answers one
  `download-result` with an `outcome`: `started`, `denied`, `no_action`,
  `too_large`, `refused_name` or `failed`. `decideDownload`
  (`packages/app-sdk/download.ts`) decides for the broker and the mock host
  alike.
- `started` means the browser has the file. No browser tells a page whether the
  person kept, cancelled or blocked a download, so there is no `saved`.
- A download needs a click or key press in that app, read as a copy's is (see
  [Clipboard](#clipboard)). Unlike a copy, a browser without `userActivation`
  gets none: nothing in the browser stops a page downloading from its own
  document, so the broker's check is the only gate.
- Activation outlives a click by seconds, so one app may start one download a
  second (`MIN_DOWNLOAD_GAP_MS`); a sooner one is `no_action`.
- `safeDownloadName` makes the only name used: the last path segment, without
  control, bidi or zero-width characters or those Windows refuses, never a
  Windows device name, its stem at most 200 bytes. The extension must be in a
  fixed table, which also gives the content type, so the app never sends a type
  and the two cannot disagree. Types that run when opened (html, svg, scripts,
  executables) are `refused_name`. Adding an extension is additive; removing one
  is breaking.
- At most `DOWNLOAD_MAX_BYTES` (32 MiB).
- The app chooses the name and contents, and an archive or spreadsheet can hold
  anything; the approval says so.

## Repository files

An app that declares `files:read` reads the repository files its `files:`
patterns match, as text or bytes:

```yaml
platform: "1.8"
capabilities: [catalog:read, files:read]
files:
  - "factories/**/*.yaml"
  - "theme/**"
```

- Patterns are relative to the repo root. `*` and `?` stay within a segment,
  and `**` is a whole segment that spans any number of them. `files:` without
  `files:read`, `files:read` without `files:`, an absolute or `..` pattern,
  `[`, `{` or `!`, and a pattern whose literal part is excluded are all refused
  when `app.yaml` is read. The patterns join the capability key only when there
  are some, so an app approved before `files:` existed keeps its key, and
  changing one sends the app back for review. Approval lists each pattern.
- One module, `packages/app-sdk/repo_files.ts`, decides what a path may look
  like, what a pattern matches and what is excluded. The broker, the mock host,
  `app.yaml` parsing and serve all import it. A path that is not already in its
  one spelling is refused, never rewritten. The broker checks the path against
  the patterns and sends serve only that path, so serve reads what was
  authorized. `file.list` names some of the app's own patterns, or all of them
  when it names none.
- Never served, whatever the patterns say: any `.git` segment, any segment
  starting `.swamp` (so `.swamp.yaml`, which can hold a datastore token), the
  repo root's `vaults/`, and secret-looking names in any segment (`.env`,
  `.env.*`, `*.pem`, `*.key`, `*.p12`, `*.pfx`, `id_rsa*` and the other SSH
  keys, `.npmrc`, `.netrc`, `.pgpass`). Names are compared without case, since
  macOS and Windows open `.GIT/config` as `.git/config`. A segment ending in a
  dot or space, holding a colon, backslash or control character, or shaped like
  an 8.3 short name (`GIT~1`) is refused, as other spellings of a file on
  Windows. The list is a floor, not a scanner: the patterns, and the operator
  who approves them, decide what else is readable, and `.gitignore` is not
  consulted.
- Serve (`RepoFileReader`, `src/domain/apps/repo_file_reader.ts`) resolves the
  path's real target. The target must stay inside the repo's real root and pass
  the exclusions itself, so a symlink inside the repo is followed but never one
  that leaves it or lands in `.git`. A symlink in a declared folder can show an
  undeclared file elsewhere in the repo. Only regular files are read, after a
  stat (opening a FIFO would block) and a check that the opened file is the one
  stated. Refusals name the requested path, never a host path.
- A read is capped at 2 MiB (`FILE_READ_MAX_BYTES`) and refused above it, not
  cut. Text must be UTF-8; bytes travel as base64 and reach the app as a
  `Uint8Array`. Each read returns a sha-256 `digest`; sent back as `ifDigest`,
  a match answers `unchanged` with no content, which is how an app polls. There
  is no change feed. A listing returns path, size and mtime, sorted, and stops
  with `truncated` at 5,000 files or 50,000 entries looked at. It never walks
  into an excluded or symlinked folder, and lists a symlinked file only when its
  target is inside the repo and not excluded. Serve runs 8 file requests at a
  time per connection and queues the rest, since each read may hold the cap in
  memory.
- Serve needs `read` on `access:swamp/repo-files`. Behavior and workflow grants
  do not cover it, because a raw file would get round a deny on one behavior.
  An admin has it through `access:*`, and so does anyone granted `read` on
  `access:*`. The local dashboard's child runs with no auth, so it reads. The
  requests are ordinary serve requests: any client holding the grant reads any
  file that is not excluded, with no patterns, and every read is audited like
  `data.get`.
- The repo is serve's own `--repo-dir`: its checkout or workspace folder, never
  a developer's tree. A follower forwards both requests to the leader, so every
  viewer reads the leader's checkout. Under managed config, definitions and
  workflows live in the datastore, so `models/**` in a checkout may not be what
  serve runs.
- The requests travel on the socket, not the HTTP route, which only follower
  reads may use. The local dashboard forwards them to its child.

## Approval

An installed or built app stays off until an operator enables it, with `swamp app
approve` or the dashboard's Manage apps page. Both send `app.approve` and
`app.revoke`, which need `admin` on `access:swamp/app-approval`. They are refused
for anyone else. `read` there reviews instead of managing: `app.list` returns
the whole catalog, approvals and problems included, with `canReview` set and
`canManage` not, and names in `openable` the apps that viewer may open, so the
dashboard shows Manage apps without its buttons and launches only those. The
broker never
exposes them. The page sends the capability key it showed, so an app that changed
meanwhile is refused.

An approval is a `ControlPlaneStore` record keyed by app name, holding the
capability key (`ControlPlaneAppApprovalRepository`). Every serve instance and the
CLI read the same record on each use, so a change needs no poller. A code update
with the same capabilities stays enabled. New capabilities send the app back to
review and stop it serving, and so does a new origin: the key records whether the
app is local, a mounted source or a pulled extension, so a pulled app never
inherits the approval of a local one with its name. `swamp app approve` shows
what the app asks for and asks first, unless given `--yes`.

Each app is its own resource, `access:swamp/apps/<name>`, and opening it needs
`read` there, or the approval right above. A grant on `access:swamp/apps/*`
covers every app, one on `access:swamp/apps/@acme/*` a collective's, and a deny
on one app beats a wider allow because every check names that app. A viewer
lists only the enabled apps they may read, without who approved them; one with
no grant sees an empty list. An integration token, or any viewer an operator
has not chosen, reaches no app. A
dashboard with an app open re-reads the list every 60 seconds, hidden or not, and
closes a frame whose app is gone.

On the local dashboard `app.approve` and `app.revoke` are hub actions that run the
CLI, like the other [local actions](./local-dashboard.md#actions). A v2 custom
datastore's store is reachable only through serve, so the CLI refuses and says so.

## Local development

`swamp app dev` starts Vite on loopback and writes a registration under
`.swamp/app-dev/`, touched every 5 seconds. The local dashboard's child follows it,
and its iframe loads the Vite URL with the real broker, so HMR runs inside the
real sandbox. A registration needs a loopback URL, a recent heartbeat, and an app
in the repo's own `extensions/apps/` folder at the same path. Serve never follows one.
Each app frame opens its own socket through the hub, under the same forwarded
reads.
The local dashboard forwards `data.subscribe`, which its child answers with
`data_feed_unavailable`, so `useDataChanges` polls; `run.attach` is not
available locally.

Bun is the only toolchain: the scaffold pins it in `mise.toml`, and `app build`
and `app dev` run Vite under Bun, through `mise exec` when the folder has a mise
config.

The `swampApp()` Vite plugin answers with `appResponseHeaders`, with three pinned
additions: the HMR socket, Vite's inline refresh script, and loopback frame
ancestors, because the hub is a different origin. Vite allows `Origin: null`, so
other sandboxed pages on the machine could read app source while it runs.

## Theme and components

The dashboard sends its tokens over the bridge, and the SDK sets them as
`--swamp-*`. `theme.css` maps those onto shadcn's variables. `--chart-1..5` is its
own categorical set: the dashboard's `--chart-bar-*` are status colours and fail a
colour-separation check as five series.

Both themes meet WCAG 2.2 AA: text tokens are at least 4.5:1 on every surface,
including status colours on their tints and white on the accent, and chart
series, status marks, idle tiles and control edges (`--border-strong`, which
`--input` maps to) at least 3:1. Card and divider borders are decorative and
stay faint.

`swamp app init` copies the full shadcn component set, the SDK and the client into
the app. The set came from `shadcn add --all`, with two changes for the sandbox:
`sonner` takes its mode from the bridge, and `sidebar` writes no cookie. Rendered
markdown takes the `swamp-prose` class, because Tailwind's reset strips lists. The `dashboard` and `gallery` templates are in
`packages/app-sdk/templates/`. The gallery holds one d3 example per data source.
React owns the DOM, and d3 does scales, shapes and layouts.

## The SDK

Every request an app may make is in `AppRequestMap`
(`packages/client/protocol.ts`) with its payload and reply, mirrored from serve's
own types, so `useRequest("data.query", …)` and `useSwamp().request` are typed by
name and a request outside the map does not compile. The SDK exports every
protocol type, the run reducer behind `useWorkflowRun()`, and `createMockHost`,
which plays scripted `streams` as well as single replies. A stream that ends early
or is aborted sends `cancel` for its request id, which stops following; the run
goes on. Serve stamps each run event with `at` when it is emitted, so a late
attach replays real timing; `runClock` gives "now" on serve's clock. `started`,
`job_started` and `step_started` also carry `startedAt` from the run record: a
run continued after a restart sends `started` and `job_started` again, and the
reducer keeps the recorded start rather than the continuation's.

`useMethodRun()` runs a method listed under `methods:`. Unlike a workflow run,
calls overlap: each returns a promise for its own result, so an app can fire
several edits at once, and `state` (from `methodRunReducer`) shows the latest
call. It was added in platform 1.1.

`useDataChanges({ behaviors })` hears of data changes through `data.subscribe`,
which `data:read` allows: it sends names and versions, never content, filtered by
the viewer's current read access. A subscription from an old cursor replays the
log's retained window, so it can name items since deleted, which `data.query` no
longer finds; that metadata is the one thing it adds over a query. Its
`version` goes up on each change, so an app refetches when it moves instead of
polling. `followDataChanges` resubscribes from the last cursor when the stream
drops, starts afresh (and bumps `version`) when the gap was compacted, and polls
when serve answers `data_feed_unavailable`, as on a v2 datastore. The pages are
replies marked `done: false`, which `endsRequest` keeps open, so the broker and
the client hold the request until an error or a cancel. It was added in
platform 1.2.

The kit exports sonner's `toast` beside its `Toaster`, so both use the
platform's one sonner store; an app importing `sonner` itself would bundle a
second store its `Toaster` never reads. The scaffold mounts `<Toaster />`. It
was added in platform 1.3.

Platform 1.4 adds d3's interaction and format modules (`d3-selection`,
`d3-zoom`, `d3-brush`, `d3-drag`, `d3-format`, `d3-time-format`,
`d3-interpolate`, `d3-force`), so an app handles zoom and brush gestures with d3
while React keeps rendering: the gesture's transform goes into state. It leaves
out `d3-transition` and `d3-axis`, which write to nodes React owns.

Platform 1.7 adds the `microphone` capability, `useAudioRecorder()` over
`AudioRecorder` and `recordAudio()`, and `blobToBase64` and `base64ToBlob`;
`createMockHost` takes `audio` to play a recording host.

Platform 1.8 adds the `files:read` capability, `readRepoFile()` and
`listRepoFiles()`, and `useRepoFile()` (which polls with `ifDigest` only when
given `pollMs`, since serve audits each read) and `useRepoFiles()`;
`createMockHost` takes `files` and answers with serve's rules.

Platform 1.9 adds the `clipboard:write` capability, `copyText()` and
`ClipboardWriteError`, and `useCopyText()` (whose `status` is `copied` for
`resetMs`, two seconds by default); `createMockHost` takes `clipboard` and
records what it copied in `copied`.

Platform 1.10 adds a `methods:` entry with no behavior, granting its methods on
every behavior of its type, and `methodRunTypes()`; serve's `expectedType`
accepts a set of types.

Platform 1.11 adds `pageUrl` to `init` and `useSwamp()`, `appLink()`,
`appLinkHref()`, `isPlainLeftClick()` and `useAppLink()` (see [Links](#links));
`createMockHost` takes `pageUrl` and `path` and records accepted moves in
`navigations`.

Platform 1.12 holds an app's requests while its socket connects instead of
refusing them, and `createMockHost` takes `connected: false` and returns
`setConnected` to play a late connection. The mock holds without a time limit.

Platform 1.13 adds `model.lifecycle.history`, a behavior's lifecycle
transitions newest first, under `data:read` as `data.versions` is.

Platform 1.14 makes a move push a history entry (see [History](#history)), a
behaviour change for every app on major 1, and adds `navigate`'s `replace`
option, `NavigateOptions`, `useUnsavedChanges()`, `useSwamp().navigationGuard`
and the `navigation-guard` feature (see [Unsaved changes](#unsaved-changes)).
`createMockHost` records `moves` with their mode and the app's `unsaved` state,
answers a path outside the app with its path, and takes `setPath()` to play
Back; it applies no rate limit.

Platform 1.15 adds the `downloads:write` capability, `saveFile()` and
`SaveFileError`, and `useSaveFile()` (whose `status` is `started` for `resetMs`,
two seconds by default); `createMockHost` takes `downloads` and records what it
started in `downloads`.

## The app platform

Swamp serves what apps share, so it moves with the server instead of being frozen
into each app. An app bundles only its own code.

### What it holds

Platform 1 is React and ReactDOM, the SDK with its React hooks, the UI kit (the
shadcn components, compiled once as a library), the d3 modules, and the theme
with the kit's compiled CSS. Fast-moving libraries stay out: an app that wants
recharts bundles it, under the dependency audit.

### Serving

Serve answers `/app-platform/<major>/<file>` from the swamp binary, as it does the
dashboard; the hub and the local dashboard answer the same path. The path carries
the major only, so every app on a major gets the newest minor this swamp holds.
The files are not secret, so no launch token: they are answered with
`access-control-allow-origin: *`, because a frame's origin is opaque, and an
ETag. Hashed files (`chunks/`, `assets/`) are `immutable`; entry files keep fixed
names, so they are `no-cache` and revalidate, and an upgrade never leaves a
cached entry asking for a chunk that is gone. An app's `script-src`, `style-src` and `font-src` allow
`/app-platform/<major>/` beside its own files. The modules import each other by
relative path, so one React instance is shared.

### The contract

`app.yaml` names the platform it was built for: `platform: 1`, or `platform: "1.4"`
for an app using something added in 1.4. Serve refuses an app whose platform it
does not hold, or whose minimum minor is newer than its own, and says which:
`app list` reports it as the app's `platformProblem` (the catalog's `problems`
holds only unreadable apps), launch refuses it, and `app approve` refuses to
enable it.

Each read capability names the platform it arrived in (`CAPABILITY_PLATFORM` in
`src/domain/apps/app_platform.ts`; `federation:read` is 1.6). An `app.yaml` that
declares an older platform than a capability it names is warned about by `app
build` and `app dev`, refused by `extension push`, and noted by `app list` as
`declaredPlatformProblem`. Serve still runs such an app when it holds the
platform, since only an older swamp would be misled by the claim.

- Within a major the platform only adds. A dependency's patch or minor release
  ships in the next minor, in place, to every app on that major.
- A breaking change, from swamp or a dependency, is a new major.
- Swamp is to carry the current major and the one before. A major leaving support
  is to be flagged by `swamp app list`, the registry and the dashboard for at
  least one release first; after that its apps are refused with "rebuild against
  platform N". Serving several majors works today (compile embeds every
  `dist/<major>/`, serve answers each), but the build, CI and the audit name
  major 1; a second major needs them to loop over `packages/app-platform/<n>/`.
- Apps get swamp's surface, not raw libraries (the kit's `Button`, not radix), so
  swamp can absorb an upstream break inside a major. Replacements are marked
  deprecated in the types and kept until the next major.

### Source, build and updates

`packages/app-platform/<major>/` holds each supported major: exact pins and a
lockfile for every outside library, the UI kit's source, and the entry module of
each served file. The SDK's source stays in `packages/app-sdk` and
`packages/client`. `deno run build-app-platform` bundles each major into
`packages/app-platform/dist/<major>/`, with a `platform.json` naming the exact
minor, every library version and each file's hash. CI and `verify-build` build
it before compile, and compile embeds it. Compile refuses a missing or stale
build (its minor differs from the source's) unless given `--no-app-platform`; a
binary built that way refuses apps saying it has no app platform.

The minor is kept in `packages/app-platform/<major>/platform.json`, and gates in
`verify-build` keep it honest (`integration/app_platform_rules_test.ts`):

- the export names of swamp's own modules (`sdk`, `sdk-react`, `ui`) are
  snapshotted in `surface.json`; removing one fails, and adding one fails until
  the minor is bumped and `deno run app-platform-surface` is rerun;
- each pinned library's major must match its major's promise (React 19 on 1),
  and the pins must match the lockfile;
- the pinned libraries pass the same OSV and npm trust audit as an extension.

The snapshot holds names, not signatures, so a narrowed type is not caught, and a
library module added to the platform (as the d3 modules in 1.4) bumps the minor
by hand. Fixture apps built against earlier minors are not yet run against the
current one.

An old major is frozen except for security patches, and its folder is deleted when
its window ends.

### Apps

`swampApp()` resolves the platform's modules ahead of Vite, so they never enter
the bundle: a build imports `/app-platform/<major>/<file>`, and `app dev` the
platform's development build, which its Vite server answers from the app's own
copy, so dev needs no dashboard and its CSP names only its own host. `swamp app
init`, `dev` and `build` rewrite `<app>/.swamp-platform/` (git-ignored, never
bundled) from the swamp running them: the SDK's source, the kit's declarations
with the declarations they reach in its libraries, and the dev build. Swamp
carries those last two as one deterministic `authoring.tar.gz` per major,
unpacked into the app; serve answers only the production files, never `dev/`. An app's
`package.json` holds its build tools, and React and d3 for `bun test`, pinned to
the versions the platform serves.

`swamp app init` writes `platform:` as the major and minor of the swamp running
it, and `swamp app build` warns when an app names none.

Apps build with Vite: its dev server carries HMR into the sandbox, and apps with
their own npm libraries need a real bundler. The cost is that build toolchain in
each app's audited dependencies.

## Tests

| Claim | Test |
| --- | --- |
| The client protocol matches serve | `packages/client/protocol_test.ts` |
| Every app reply type matches serve's, field for field | `integration/app_reply_types_parity_test.ts` |
| A stream that stops early stops following, never the run | `packages/client/stream_cancel_test.ts` |
| The exposed set is exactly this list, and each type exists in client and serve | `integration/app_capability_rules_test.ts` |
| Dev differs from production only as pinned | `packages/app-sdk/headers_test.ts` |
| The mock host and the broker behave alike | `packages/testing/app_bridge_conformance.ts` |
| A link's href is the dashboard address; only a plain left click is the app's | `packages/app-sdk/links_test.ts` |
| `init` carries the page URL in both address forms, and only when given | `packages/dashboard/src/apps/broker_test.ts`, `apps_routes_test.ts`, `packages/app-sdk/bridge_transport_test.ts` |
| A type-wide entry pins its types, and a named entry decides alone | `packages/app-sdk/capabilities_test.ts`, `integration/app_method_type_pin_test.ts` |
| The route keeps its security rules | `src/serve/app_assets_test.ts` |
| `Origin: null` is refused | `src/serve/origin_test.ts` |
| The recorder's grant check, ceilings and release | `packages/dashboard/src/apps/host_recorder_test.ts` |
| A copy needs the grant, the cap, and a person's action in that frame | `packages/app-sdk/clipboard_test.ts`, `packages/dashboard/src/apps/host_clipboard_test.ts` |
| A download needs the grant, the cap, a safe name, and a person's action in that frame | `packages/app-sdk/download_test.ts`, `download_property_test.ts`, `packages/dashboard/src/apps/host_download_test.ts` |
| A device capability reaches no request, and the frame is delegated no feature | `integration/app_capability_rules_test.ts` |
| Approvals hold across instances | `integration/apps_test.ts` |
| Paths, patterns and exclusions agree everywhere | `packages/app-sdk/repo_files_test.ts`, `repo_files_property_test.ts` |
| Serve refuses escapes, exclusions and symlinks out | `src/domain/apps/repo_file_reader_test.ts` |
| File requests need the grant, and queue past 8 at once | `integration/app_repo_files_test.ts` |

## Not yet

- Safari has not been tried. Chromium and Firefox have.
- A run cannot be started from an app on the local dashboard, so run flows are
  tried against the mock host or under serve.
