# Swamp apps

An app is a React page viewers open at `/apps/<name>`, behind the dashboard's
sign-in. It runs in a sandboxed iframe and reaches swamp only through the
dashboard, limited to what its `app.yaml` declares and what the viewer may do.
Swamp serves React, the SDK, the shadcn UI kit and d3, so an app bundles only
its own code.

Build an app for an interactive view people use: a board, a run console, an
inventory browser. For a one-off analysis of run output write a report instead
([extension guide](../extension/guide.md)).

| Need                                                                                         | Read                                                           |
| -------------------------------------------------------------------------------------------- | -------------------------------------------------------------- |
| A recipe: live data, editing through methods, run console, charts, deep links, external APIs | [references/patterns.md](references/patterns.md)               |
| Hook signatures, every request and its payload, mock host, error codes                       | [references/sdk.md](references/sdk.md)                         |
| Something does not load, is refused or looks wrong                                           | [references/troubleshooting.md](references/troubleshooting.md) |

## The shape

A behavior is the backend, swamp data is the database, the app is the view. The
app reads data and run history, and it changes things only by running a method
or workflow its `app.yaml` names. Secrets, API calls and validation live in
behaviors, never in the app.

## Build one

```bash
swamp app init @acme/board                      # into extensions/apps/board; default template asks runs:read for its sample chart: prune
swamp app init @acme/charts --template gallery  # one d3 example per data source; prune its capabilities
cd extensions/apps/board && bun install
swamp app dev        # hot reload inside the local dashboard (swamp dashboard)
bun test             # src/**/*.test.ts against a mock host
bunx tsc --noEmit    # type-check; request names and payloads are typed
swamp app build      # writes dist/
```

Bun is the toolchain, pinned in the app's `mise.toml`; `app build` and `app dev`
run through `mise exec` when that file is there. `init`, `dev` and `build`
rewrite `.swamp-platform/` (git-ignored; types, test copies and the dev build).
Never edit it, and never import from it.

Layout: `app.yaml`, `src/main.tsx` (provider, keep it), `src/App.tsx`, logic in
plain `src/<feature>/*.ts` modules so tests reach it, `src/index.css` (keep its
two imports).

## app.yaml

```yaml
name: "@acme/board" # your collective; the folder name is the last part
title: Board
entry: dist/index.html
bridge: 1
platform: "1.4" # the platform minor whose APIs the app uses
capabilities: [data:read]
run: [] # workflows the app may start, e.g. ["@acme/nightly"]
methods: # behavior methods the app may run
  - behavior: team-board # behavior name (`model:` also accepted)
    type: "@acme/board" # its type, pinned
    methods: [move_ticket, add_ticket] # required: only these may run
  - type: "@acme/agent" # no behavior: any behavior of this type (platform "1.10")
    methods: [run]
```

Set `platform:` to the newest minor whose API the app uses: `1` covers
`useRequest`, `useWorkflowRun`, `useSwamp` (with `navigate`) and the kit;
`useMethodRun` needs `"1.1"`, `useDataChanges` `"1.2"`, `toast` `"1.3"`, the d3
interaction and format modules `"1.4"`, `federation:read` `"1.6"`, the
`microphone` capability and `useAudioRecorder` `"1.7"`, `files:read` and
`useRepoFile` `"1.8"`, `clipboard:write` and `useCopyText` `"1.9"`, a `methods:`
entry with no behavior `"1.10"`, `useAppLink` `"1.11"`, requests held while the
dashboard connects with the mock host's `connected` option `"1.12"`, and
`downloads:write` and `useSaveFile` `"1.15"`. `swamp app init` writes the minor
of the swamp running it and `swamp app build` warns when the line is missing; an
older swamp than the app needs refuses it rather than failing at load.

| Capability        | Allows                                                                                                    |
| ----------------- | --------------------------------------------------------------------------------------------------------- |
| `runs:read`       | `workflow.run.search`, `workflow.run.summary`, `workflow.history.*`, `model.usage.summary`, `run.attach`  |
| `data:read`       | `data.get`, `data.query`, `data.search`, `data.versions`, `model.output.search`, `data.subscribe`         |
| `catalog:read`    | `workflow.search`, `workflow.get`, `model.search`, `model.get`                                            |
| `health:read`     | `useHealth()`                                                                                             |
| `workers:read`    | `worker.list`                                                                                             |
| `microphone`      | `useAudioRecorder()`: the dashboard records for the app (platform `"1.7"`)                                |
| `files:read`      | `file.read`, `file.list` for repository paths the `files:` patterns match (platform `"1.8"`)              |
| `clipboard:write` | `useCopyText()`: the dashboard copies text for the app after a click or key press (platform `"1.9"`)      |
| `downloads:write` | `useSaveFile()`: the dashboard downloads a file after a click or key press (platform `"1.15"`)            |
| `run: [names]`    | `workflow.run` for exactly those workflows                                                                |
| `methods:`        | `model.method.run` of exactly the listed methods, on those behaviors, only while each has the pinned type |

A `methods:` entry with no `behavior:` grants its methods on every behavior of
its `type`, for an app that lists behaviors with `model.search` and cannot know
their names. One such entry per type. An entry naming the requested behavior
decides alone and is never widened by a type-wide entry, but it does not narrow
one either: a request by id, or for an unlisted name, takes the type-wide entry.
A method several type-wide entries list runs on a behavior of any of their
types; serve refuses any other type.

A request outside them is refused with `app_capability_denied`. Vault, access,
audit and app-management requests are never available. Ask for the fewest: a new
capability sends the app back for operator review. The viewer's own grants still
apply on top, so an app never adds rights.

## Read, change, follow

```tsx
import {
  useDataChanges,
  useMethodRun,
  useRequest,
  useSwamp,
  useWorkflowRun,
} from "@swamp-club/app-sdk/react";
import { Button, Card, toast } from "@swamp-club/ui";

// typed by name: a typo or wrong field does not compile
const { data, error, refetch } = useRequest("data.query", {
  predicate: 'modelName == "team-board" && specName == "ticket"',
});
const tickets = data?.data.results.map((r) => r.content) ?? [];

// refetch on change instead of polling (falls back to polling by itself)
const { version } = useDataChanges({ behaviors: ["team-board"] });
useEffect(() => {
  if (version > 0) refetch();
}, [version, refetch]);

// change things only through a listed method; calls may overlap
const method = useMethodRun();
await method.run({
  modelIdOrName: "team-board",
  methodName: "move_ticket",
  inputs: { id, title, column: "done" },
}); // rejects with the method's error

// start a listed workflow, or attach to a running one, and watch it live
const { run, start, attach, stop } = useWorkflowRun();
await start({ workflowIdOrName: "nightly", inputs: { env: "dev" } });
run.steps["build/compile"]?.status;
```

- A `data.query` with `select` answers in `data.projected`, not `results`.
- Inputs reach methods as literal data; workflow inputs may not contain `${{`.
  Validate inputs in the behavior's schema: any viewer may send them.
- `stop()` or unmounting stops following; the run goes on. Apps cannot cancel
  runs.
- `useSwamp().app.local` is true on the local dashboard, which refuses runs and
  method runs: disable those controls there, and try write flows under
  `swamp serve --dashboard` or with `createMockHost`.

## Record and play audio

An app's frame cannot use the microphone itself, so the dashboard records for
it. It needs `microphone` in `capabilities:` and platform `"1.7"`. The browser
asks the viewer on the first recording, not before; the app draws its own
recording UI.

```tsx
import { blobToBase64 } from "@swamp-club/app-sdk";
import { useAudioRecorder, useMethodRun } from "@swamp-club/app-sdk/react";

const recorder = useAudioRecorder(); // { supported, status, level, error, start, stop }
const method = useMethodRun();

// start() resolves when the recording ends: stop(), or the 5 min / 4 MB ceiling
const clip = await recorder.start({ maxSeconds: 60 }); // { blob, mimeType, durationMs, ended }
await method.run({
  modelIdOrName: "voice-notes",
  methodName: "transcribe",
  inputs: { audio: await blobToBase64(clip.blob), mimeType: clip.mimeType },
});

// playback: an audio element plays blob:, data: and https: sources
new Audio(URL.createObjectURL(clip.blob)).play();
```

- The behavior decodes the base64 and writes the bytes with
  `context.createFileWriter()` under the clip's `mimeType` (webm/opus in
  Chromium and Firefox, mp4 in Safari); never assume one format.
- `start()` rejects with an `AudioRecordError` whose `status` is `denied` (no
  capability, or the viewer refused), `unsupported` (an older dashboard, or one
  not on HTTPS or localhost) or `error`.

## Copy to the clipboard

The frame cannot write the clipboard itself, so the dashboard copies for it. It
needs `clipboard:write` in `capabilities:` and platform `"1.9"`.

```tsx
import { useCopyText } from "@swamp-club/app-sdk/react";

const { copy, status, error, supported } = useCopyText();
<Button onClick={() => copy(reference)}>
  {status === "copied" ? "Copied" : "Copy reference"}
</Button>;
```

- Call `copy()` straight from a click or key handler. A copy with no click or
  key press in the app just before it (on load, on a timer, after a long await)
  is refused as `no_action`.
- Plain text only, up to 1,048,576 characters. Reading the clipboard is not
  offered.
- `copy()` resolves `true`, or `false` with `error.code` set: `denied` (no
  capability), `no_action`, `too_large`, `unsupported` (an older dashboard) or
  `failed` (the browser refused). `status` is `copied` for two seconds
  (`useCopyText({ resetMs })`), then `idle`.

## Offer a file to save

The sandbox blocks downloads started in the frame (`<a download>` does nothing),
so the dashboard starts them. It needs `downloads:write` in `capabilities:` and
platform `"1.15"`.

```tsx
import { useSaveFile } from "@swamp-club/app-sdk/react";

const { save, status, error, supported } = useSaveFile();
<Button
  onClick={() =>
    save({ name: "fleet.cdx.json", data: JSON.stringify(sbom, null, 2) })}
>
  Download CycloneDX
</Button>;
```

- Prepare the data first and call `save()` straight from a click or key handler.
  With no click or key press just before it, or within a second of the last
  download, it is refused as `no_action`.
- `data` is a string (saved as UTF-8), `Uint8Array` or `ArrayBuffer`, up to 32
  MiB. For several files, save one zip.
- The name's extension sets the content type and must be json, csv, tsv, txt,
  log, md, xml, yaml, yml, pdf, png, jpg, jpeg, webp, zip, gz, tgz, tar or xlsx.
  Others, html and svg included, are `refused_name`.
- `save()` resolves `true` once the browser has the file, or `false` with
  `error.code` set: `denied` (no capability), `no_action`, `too_large`,
  `refused_name`, `unsupported` (an older dashboard) or `failed`. The browser
  never says whether the person kept it, so do not show "Saved".

## Read repository files

```yaml
platform: "1.8"
capabilities: [files:read]
files: ["factories/**/*.yaml", "theme/**"] # relative to the repo root
```

```tsx
import { useRepoFile, useRepoFiles } from "@swamp-club/app-sdk/react";
const { file } = useRepoFile("factories/team.yaml"); // file?.text, file?.digest
const font = useRepoFile("theme/inter.woff2", { as: "bytes" }); // font.file?.bytes
const { files, truncated } = useRepoFiles(["theme/**"]); // path, size, mtime
```

- `*` and `?` stay in one segment, `**` spans folders. Changing a pattern sends
  the app back for review.
- Always refused: `.git`, `.swamp*` (including `.swamp.yaml`), root `vaults/`,
  `.env*`, keys and certificates, paths leaving the repo, and symlinks that
  point out or into `.git`. The list is a floor: never write a pattern that
  covers a secret.
- 2 MiB per read; text must be UTF-8, else read `as: "bytes"`. Load a font with
  `new FontFace(name, bytes)` (the CSP blocks font URLs outside the app).
- Poll with `useRepoFile(path, { pollMs: 5000 })`: it sends the last `digest` as
  `ifDigest`, so an unchanged file costs no content. Off by default; serve
  audits each read.
- The viewer needs `read` on `access:swamp/repo-files` under serve; the local
  dashboard needs nothing.

## Test

```ts
import { connectApp, createMockHost } from "@swamp-club/app-sdk";
const host = createMockHost({
  app: { capabilities: ["data:read"] }, // refuses what this grant would
  responses: { "data.query": { data: { results: [], total: 0 } } },
  streams: { "workflow.run": [{ kind: "job_started", jobId: "build" }] },
  // files: { "theme/a.css": "body{}" }, with files:read and files: in app
});
const { client } = await connectApp({}, host.port);
```

React and d3 come from the app's dev dependencies (pinned to the platform); the
UI kit is types only, so test logic modules, not rendered kit components.

## Rules that catch people out

- Never put an API key in an app; the bundle is readable and apps have no vault.
  Call the API from a behavior and read its data.
- `fetch` works only for keyless HTTPS APIs that allow CORS from origin `null`.
  An app can send anything it reads to any HTTPS site; tell the operator.
- Import components from `@swamp-club/ui` before writing your own. Swamp serves
  `react`, `react-dom`, the SDK, the kit, and d3's `array`, `scale`, `shape`,
  `hierarchy` and (from `"1.4"`) `selection`, `zoom`, `brush`, `drag`, `format`,
  `time-format`, `interpolate`, `force`; anything else (icons, date libraries)
  is bundled: declare it in `dependencies`, not `devDependencies`, so push
  audits it. Never add a second React.
- Use `--swamp-*` and shadcn variables, never literal colours. Series use
  `--chart-1..5`; run status `--swamp-success`, `--swamp-danger`,
  `--swamp-running`, `--swamp-cancelled`, `--swamp-warning`, `--swamp-info`.
  Label or legend every chart.
- Use d3 to compute (scales, path strings, layouts) and JSX to render the
  `<svg>`; see the chart recipe for when d3 should own a node. Use `max` from
  `d3-array`, not `Math.max(...values)`.
- Keep `swampApp()` in `vite.config.ts` and do not set `base`; the app is served
  under a per-launch path.
- Use `navigate(path)` and `path` from `useSwamp()` for deep links; there is no
  router to install. Render each view from `path` so browser Back works, and
  pass `{ replace: true }` for redirects. Report an edited, unsaved form with
  `useUnsavedChanges(dirty)` so the dashboard asks before it is lost. Put in-app
  links on `useAppLink(path)`, never a bare `href`: the frame's own address
  opens a broken page in a new tab.

## Enable and ship

```bash
swamp app list
swamp app approve @acme/board  # shows the grant and asks; --yes skips. Needs admin on access:swamp/app-approval
swamp app revoke @acme/board
```

Never approve an app on the user's behalf; show them the command. Under serve,
viewers need a grant per app, or one for every app:

```bash
swamp access grant create --subject group:analysts --allow read --on 'access:swamp/apps/@acme/board'
swamp access grant create --subject group:ops --allow read --on 'access:swamp/apps/*'
```

Add `--server <url>` to act on a serve, where one approval covers every
instance. Operators can also use Manage apps in the dashboard.

To publish, list the folder in the extension manifest, with the behaviors it
needs, and push:

```yaml
behaviors:
  - board.ts
apps:
  - board
```

Run `swamp app build` first. `app.yaml`, the built `dist/`, `package.json` and
`bun.lock` ship; sources do not. Push checks every package in `bun.lock` at its
locked version, and audits on npm and OSV everything the app's `dependencies`
reach, leaving out the modules swamp serves; build tools in `devDependencies`
get only the lock checks, so declare every library the code imports under
`dependencies` (`bun add`, not `bun add -d`). It refuses an app without
`bun.lock`, with another lockfile, with any package from outside the npm
registry (git, file, URL, link, workspace, another registry), with `overrides`,
`resolutions`, `trustedDependencies` or `patchedDependencies`, with a package
listed twice at different versions, or whose name is outside the extension's
collective. An extension may ship only apps. Workflows it ships must be named in
its collective (`@acme/nightly`), so name a workflow an app will `run:` that way
from the start. `quality` and `push --dry-run` need the network and a login with
membership of the collective.
