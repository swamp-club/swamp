# App SDK reference

- [Imports](#imports)
- [Provider and context](#provider-and-context)
- [Hooks](#hooks)
- [Requests an app may send](#requests-an-app-may-send)
- [Streams on the client](#streams-on-the-client)
- [Testing with the mock host](#testing-with-the-mock-host)
- [Errors](#errors)

## Imports

| Specifier                   | Holds                                                                                                                                                                                                    |
| --------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@swamp-club/app-sdk/react` | `SwampAppProvider`, `useSwamp`, `useRequest`, `useWorkflowRun`, `useMethodRun`, `useDataChanges`, `useAudioRecorder`, `useCopyText`, `useHealth`, `useTheme`, and their result types (`UseWorkflowRun`…) |
| `@swamp-club/app-sdk`       | every protocol type (`DataRecord`, `WorkflowRunSearchItem`…), `createMockHost`, `connectApp`, `runClock`, `runReducer`, `methodRunReducer`, `SwampClientError`                                           |
| `@swamp-club/ui`            | the shadcn kit (`Button`, `Card`, `Table`, `Tabs`, `Dialog`, `Select`, `Sidebar`…), `Toaster` and `toast` (platform `"1.3"`), `cn`, `useIsMobile`                                                        |

Types resolve from `.swamp-platform/` through the scaffold's `tsconfig.json`
paths; run `bunx tsc --noEmit` to type-check. Import platform types with
`import type` from `@swamp-club/app-sdk`, never from `.swamp-platform/`.

## Provider and context

`src/main.tsx` from the scaffold wraps the app in `SwampAppProvider` (with a
`fallback` while connecting) and the kit's `TooltipProvider`, and mounts
`<Toaster />`. Keep all three; call `toast.success(…)` / `toast.error(…)` from
`@swamp-club/ui` for short notices.

`useSwamp()` returns:

| Field                 | Meaning                                                                                                                      |
| --------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `app`                 | `name`, `title`, `capabilities`, `run`, `methods`, `local` (true on the local dashboard, where runs and methods are refused) |
| `connected`           | the dashboard's socket is up; requests sent while it is down wait for it (up to 30 s from platform 1.12), then fail          |
| `request(type, p?)`   | one typed request; same names and types as `useRequest`                                                                      |
| `client`              | the `SwampClient`, for streams                                                                                               |
| `path`, `navigate(p)` | the app's sub-path, and a move that adds a history entry; `navigate(p, { replace: true })` overwrites it (platform 1.14)     |
| `navigationGuard`     | `{ supported }`: whether the dashboard asks before a move loses changes reported with `useUnsavedChanges` (platform 1.14)    |
| `pageUrl`             | the app's root page on the dashboard, absolute; null on a swamp older than platform 1.11                                     |
| `theme`, `visible`    | light/dark plus tokens; whether the tab is showing                                                                           |

Use `app.local` to disable write controls and say why, rather than letting the
click fail.

## Links

```ts
useAppLink(path); // { href, onClick }, spread on an <a>; platform "1.11"
appLink({ pageUrl, navigate }, path); // the same, without React
```

`href` is the view's dashboard address, so hover, Copy link, Cmd-click and
middle-click work. A plain left click is prevented and sent as `navigate`; any
click with a modifier key, or a middle click, is left to the browser, which
opens the dashboard on that view in a new tab. Without `pageUrl` (an older
swamp) there is no `href` and a click still moves in place. A path outside the
app, or with a query or fragment, gets no `href` and its click does nothing.

From platform 1.14 every move adds a history entry, and browser Back and Forward
send the app a new `path`. Render the view from `path`, never from state of the
app's own, or Back moves the address bar but not the screen. Pass
`{ replace: true }` for a redirect or a fixed-up address, so Back does not land
on it and bounce forward again.

## Unsaved changes

```ts
useUnsavedChanges(form.dirty); // platform "1.14"
```

While any mounted caller passes true, the dashboard asks Stay or Leave before
Back, Forward and its own links, and the browser may ask before reload or tab
close. Pass false once the changes are saved or discarded; unmounting clears it.
The app's own `navigate` is never asked about, so save or discard before moving
in code. The frame cannot show its own prompt: the sandbox has no modals.

The reload and tab-close prompt is best effort. Browsers show it only after a
click or key press in the page (one inside the app counts), write its text
themselves, and may skip it. Never rely on it to keep data; save drafts the
person cannot afford to lose.

## Hooks

```ts
useRequest(type, payload?, { enabled? }) // { data, loading, error, refetch }
```

Re-sends whenever the payload (compared as JSON) or the connection changes.
`enabled: false` holds it until, say, a selection exists. `error` is a string
(the message), not an `Error`. `client.request` in tests is not typed by name:
write `client.request<DataQueryReply>("data.query", …)`.

```ts
useWorkflowRun(); // { run, following, start(payload), attach(runId), stop() }
```

One run at a time; starting or attaching drops the previous one. `start()` and
`attach()` resolve when the run ends or following stops, and never reject: a
stream error lands in `run.error`, so don't `await` them before updating the UI.
`run` is a `RunState`: `runId`, `status` (`idle`, `pending`, `running`,
`succeeded`, `failed`, `skipped`, `cancelled`), `jobs[jobId]`,
`steps["job/step"]` with `output: string[]` and `error`, `log[]`
(`{ at, kind, text, tone }`), `error`. Needs the workflow under `run:` to start,
`runs:read` to attach. To attach to a run someone else started, the viewer also
needs `read` on the workflow.

```ts
useMethodRun(); // { state, running, run(payload) } — platform "1.1"
```

`run({ modelIdOrName, methodName, inputs })` resolves with the finished run
(`status`, `dataArtifacts[]`) and rejects with the method's error; a refusal
rejects with a `SwampClientError` whose `code` says why
(`app_capability_denied`). Needs the method in that behavior's `methods:` list
(`app.methods[i]` is `{ behavior, type, methods }`; no `behavior` means every
behavior of `type`, platform "1.10").

```ts
useDataChanges({ behaviors, types, pollMs, enabled }); // { version, mode, changes } — platform "1.2"
```

`version` rises on each change or poll; refetch when it moves. `mode` is
`connecting`, `live` or `polling`. Needs `data:read`.

```ts
useAudioRecorder(); // { supported, status, level, error, start(options?), stop() } — platform "1.7"
```

The dashboard records for the app; needs `microphone`.
`start({ maxSeconds?, mimeType? })` resolves with
`{ blob, mimeType, durationMs, ended }` when the recording ends (`ended` is
`stopped`, `time_limit`, `byte_limit`, `hidden` or `closed`). The host caps a
recording at 5 minutes and 4 MB, and a hidden dashboard ends it. One recording
runs at a time: a `start()` during a recording ends that one and records once it
has been delivered. `start()` rejects with an `AudioRecordError` (`status`:
`denied`, `unsupported`, `error`) when nothing was recorded, including a
`stop()` before the viewer answered the browser's prompt (`error`). `status` is
`idle`, `requesting`, `recording`; `level` is 0 to 1 while recording.
`supported` is false on a dashboard that cannot record for apps. Outside React,
`new AudioRecorder(channel)` does the same. `blobToBase64(blob)` and
`base64ToBlob(text, mimeType)` (from `@swamp-club/app-sdk`) carry clips through
method inputs and data.

```ts
useCopyText({ resetMs }); // { supported, status, error, copy(text) } — platform "1.9"
```

The dashboard copies for the app; needs `clipboard:write`. Call `copy(text)`
from a click or key handler: it posts before its first await, and the host
refuses a copy no click or key press in the app came just before (`no_action`).
It resolves `true` when copied, or `false` with `error` a `ClipboardWriteError`
whose `code` is `denied`, `no_action`, `too_large` (over 1,048,576 characters),
`unsupported` or `failed`. `status` is `idle`, `copied` (for `resetMs`, 2000 by
default) or `error`. Outside React, `copyText(channel, text)` (from
`@swamp-club/app-sdk`) resolves or rejects the same way.

```ts
useSaveFile({ resetMs }); // { supported, status, error, save({ name, data }) } — platform "1.15"
```

The dashboard downloads a file for the app; needs `downloads:write`. Call
`save()` from a click or key handler. `data` is a string, `Uint8Array` or
`ArrayBuffer` of at most 32 MiB, and the name's extension must be an allowed one
(see the guide). It resolves `true` when the download started, or `false` with
`error` a `SaveFileError` whose `code` is `denied`, `no_action`, `too_large`,
`refused_name`, `unsupported` or `failed`. `status` is `idle`, `started` (for
`resetMs`, 2000 by default) or `error`. Outside React,
`saveFile(channel, { name, data })` (from `@swamp-club/app-sdk`) resolves or
rejects the same way.

```ts
useRepoFile(path, { as?, pollMs? }); // { file, loading, error, refetch }, needs files:read
useRepoFiles(patterns?); // { files, truncated, loading, error, refetch }
```

`file.kind` is `text` (`file.text`) or, with `as: "bytes"`, `bytes`
(`file.bytes`, a `Uint8Array`); `file.digest` is the sha-256. `pollMs` (at
least 1000) re-reads with `ifDigest`, keeping `file` while it is unchanged; it
is off by default because serve audits each read. Outside React,
`readRepoFile(client, path, { as?, ifDigest? })` (which may return
`kind: "unchanged"`) and `listRepoFiles(client, { patterns? })` come from
`@swamp-club/app-sdk`.

```ts
useHealth<T>(); // the shared health snapshot (untyped), needs health:read
useTheme(); // { mode, tokens }
```

## Requests an app may send

`useRequest` and `request` accept exactly these names; anything else does not
compile. Each needs the capability shown.

| Request                           | Capability     | Useful payload fields                                                                                                                 |
| --------------------------------- | -------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `workflow.run.summary`            | `runs:read`    | `since`, `until`, `workflows[]`, `timeline`, `recentLimit`                                                                            |
| `workflow.run.search`             | `runs:read`    | `since`, `workflow`, `workflows[]`, `status`, `statuses[]`, `tags`, `limit`                                                           |
| `workflow.history.get`            | `runs:read`    | one run by id: `{ workflowIdOrName: runId, exactRun: true }`; without `exactRun` a workflow name gives its latest run                 |
| `workflow.history.logs`           | `runs:read`    | `{ runIdOrWorkflow, tail? }`; reply `type` is `log`, `no_log_file` or `empty_log`                                                     |
| `workflow.history.search`         | `runs:read`    |                                                                                                                                       |
| `model.usage.summary`             | `runs:read`    | method runs per behavior                                                                                                              |
| `data.query`                      | `data:read`    | `predicate` (CEL), `limit`, `select`, `sort`, `cursor`                                                                                |
| `data.get`                        | `data:read`    | `modelIdOrName`, `dataName`, `version`, `includeContent`                                                                              |
| `data.search`                     | `data:read`    | `query`, `model`, `type`, `tags`, `since`, `limit`                                                                                    |
| `data.versions`                   | `data:read`    | one item's versions: metadata only (`version`, `createdAt`, `size`); read content with `data.get` `version` or a `version >= 0` query |
| `model.output.search`             | `data:read`    |                                                                                                                                       |
| `workflow.search`, `workflow.get` | `catalog:read` | workflow definitions and declared inputs                                                                                              |
| `model.search`, `model.get`       | `catalog:read` | behavior definitions                                                                                                                  |
| `worker.list`                     | `workers:read` |                                                                                                                                       |
| `file.read`                       | `files:read`   | `{ path, encoding?: "text" \| "bytes", ifDigest? }`; the path must match a `files:` pattern                                           |
| `file.list`                       | `files:read`   | `{ patterns? }`: some of the app's own `files:` patterns, all when left out; reply `files[]` and `truncated`                          |
| `server.version`                  | none           | serve's version and capabilities                                                                                                      |

Predicate fields (`modelName`, `specName`, `version`, `tags.<k>`,
`attributes.<k>` for the written JSON, `createdAt`…) are in the
[data fields reference](../../data/references/fields.md).

## Streams on the client

The hooks wrap these; use them directly for custom handling. Each takes
`{ signal }`; aborting stops following, never the run.

```ts
client.workflowRunStream(payload, { signal });
client.runAttachStream({ runId }, { signal });
client.modelMethodRunStream(payload, { signal });
client.dataSubscribeStream({ behaviors, cursor }, { signal });
```

`dataSubscribeStream` never ends on its own; in a test, `break` after the pages
you expect or abort the signal, or the test hangs.

## Testing with the mock host

`createMockHost` plays the dashboard and refuses what the given grant would.
`bun test` runs `src/**/*.test.ts`.

```ts
import { connectApp, createMockHost } from "@swamp-club/app-sdk";

const host = createMockHost({
  app: {
    capabilities: ["data:read"],
    methods: [{
      behavior: "team-board",
      type: "@acme/board",
      methods: ["add"],
    }],
  },
  responses: { "data.query": { data: { results: [], total: 0 } } },
  // with files:read and files: in app, answers file.read and file.list
  // files: { "theme/a.css": "body{}", "theme/f.woff2": new Uint8Array([0]) },
  // a function of the payload works too: (p) => ({ … })
  streams: {
    "model.method.run": [
      { kind: "started" },
      { kind: "completed", run: { status: "succeeded", dataArtifacts: [] } },
    ],
    // a failure: [{ kind: "error", error: { message: "no such item" } }]
  },
});
const { client } = await connectApp({}, host.port);
for await (
  const e of client.modelMethodRunStream({
    modelIdOrName: "team-board",
    methodName: "add",
  })
) {
  // started, completed
}
```

For `workflow.run`, script the events `runReducer` folds: `started`
(`{ runId }`), `job_started`/`job_completed`/`job_skipped` (`{ jobId }`),
`step_started`/`step_completed`/`step_failed`/`step_skipped`
(`{ jobId, stepId }`; the start events may carry `startedAt`, the recorded
start, which the reducer prefers to `at`), `method_output`, `suspended`, then
`completed` or `cancelled` (`{ run }`) or `error`. Other kinds are ignored, so a
misspelt kind fails silently: assert on the folded `RunState`, e.g.
`events.reduce((s, e) => runReducer(s, { kind: "event", at: 0, event: e }), IDLE_RUN)`.
For `run.attach` the mock sends `run.attached` first, then the scripted events.
For `data.subscribe`, each entry is a page
`{ kind: "changes", changes, cursor, head }`.

`audio: { bytes?, mimeType?, durationMs?, outcome? }` makes the mock host offer
recording: an app with `microphone` gets `bytes` back on stop, and `outcome`
(`denied`, `unsupported`, `error`) fails every recording instead. Without
`audio` it plays a dashboard that cannot record.

`clipboard: { personAction?, outcome? }` makes the mock host offer copying with
the dashboard's rules, and `host.copied` lists what it copied.
`personAction:
false` refuses every copy as `no_action`; `outcome: "failed"`
plays a browser that refuses the write. Without `clipboard` it plays a dashboard
that cannot copy.

`downloads: { personAction?, outcome? }` does the same for downloads:
`host.downloads` lists each one started as `{ name, type, bytes }`, under the
name the dashboard would use.

`connected: false` plays a dashboard whose socket has not opened: requests wait
until `host.setConnected(true)` answers them in order, and `setConnected(false)`
ends open streams with `disconnected`. Unlike the dashboard, the mock never
fails a waiting request after 30 s.

```ts
const host = createMockHost({
  app: { capabilities: ["catalog:read"] },
  connected: false,
  responses: { "workflow.search": { data: { workflows: [] } } },
});
const { client } = await connectApp({}, host.port);
const reply = client.request("workflow.search"); // waits
host.setConnected(true);
await reply;
```

Render tests of kit components are not supported (the kit is types only under
`bun test`); test logic modules and reducers (`runReducer`, `methodRunReducer`)
instead. To see the UI, run `swamp app dev`, or pass a mock host's port to
`SwampAppProvider` (`<SwampAppProvider port={host.port}>`) in a standalone page.

## Errors

| Code / message                                  | Cause                                                                        |
| ----------------------------------------------- | ---------------------------------------------------------------------------- |
| `app_capability_denied`                         | the request, workflow, behavior or file path is not in `app.yaml`            |
| `file_refused`                                  | the path leaves the repo, is excluded, or a symlink points out or into .git  |
| `file_not_found`, `file_not_text`               | no such file; not UTF-8 (read it with `as: "bytes"`)                         |
| `file_too_large`                                | over 2 MiB: a read is refused, never cut                                     |
| `unauthorized` on `file.*`                      | under serve the viewer lacks `read` on `access:swamp/repo-files`             |
| `too_many_requests`                             | more than 100 requests in flight from the app (serve's per-connection limit) |
| `disconnected` "Not connected: … within 30 s"   | the dashboard's socket did not open within 30 s of the request               |
| `not_available_locally`                         | a run, method run or stream the local dashboard does not serve               |
| `method_type_mismatch`                          | the behavior's type is not one pinned under `methods:`                       |
| `data_feed_unavailable`                         | no change feed (non-v3 datastore); `useDataChanges` polls                    |
| `The app is not connected yet.`                 | `request` called before the provider connected; use `useRequest`             |
| `useSwamp must be used within SwampAppProvider` | a component rendered outside the provider                                    |
