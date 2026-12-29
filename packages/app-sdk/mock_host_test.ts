// Swamp, an Automation Framework
// Copyright (C) 2026 Elder Swamp Club, Inc.
//
// This file is part of Swamp.
//
// Swamp is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License version 3
// as published by the Free Software Foundation, with the Swamp
// Extension and Definition Exception (found in the "COPYING-EXCEPTION"
// file).
//
// Swamp is distributed in the hope that it will be useful,
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
// GNU Affero General Public License for more details.
//
// You should have received a copy of the GNU Affero General Public License
// along with Swamp.  If not, see <https://www.gnu.org/licenses/>.

import { assertEquals } from "@std/assert";
import { appBridgeConformanceSuite } from "../testing/app_bridge_conformance.ts";
import { APP_READY_MESSAGE } from "./bridge.ts";
import { connectApp, createAppConnector } from "./connect.ts";
import { createMockHost } from "./mock_host.ts";
import { listRepoFiles, readRepoFile } from "./repo_files_client.ts";
import { appLink } from "./links.ts";

/** Delivery is on microtasks, so this runs everything already sent. */
async function settle(): Promise<void> {
  for (let i = 0; i < 20; i++) await Promise.resolve();
}

appBridgeConformanceSuite({
  name: "mock host",
  start: (grant, responses) =>
    createMockHost({
      app: {
        capabilities: grant.capabilities,
        run: grant.run,
        methods: grant.methods ?? [],
        files: grant.files ?? [],
      },
      responses,
    }).port,
  startRecording: (grant) =>
    createMockHost({
      app: { capabilities: grant.capabilities, run: grant.run },
      audio: {},
    }).port,
  startDisconnected: (grant, responses) => {
    const host = createMockHost({
      app: { capabilities: grant.capabilities, run: grant.run },
      connected: false,
      responses,
    });
    return { port: host.port, connect: () => host.setConnected(true) };
  },
  startClipboard: (grant, { personAction }) => {
    const host = createMockHost({
      app: { capabilities: grant.capabilities, run: grant.run },
      clipboard: { personAction },
    });
    return { port: host.port, copied: () => host.copied };
  },
  startDownloads: (grant, { personAction }) => {
    const host = createMockHost({
      app: { capabilities: grant.capabilities, run: grant.run },
      downloads: { personAction },
    });
    return { port: host.port, downloads: () => host.downloads };
  },
});

Deno.test("connectApp: a SwampClient runs over the mock host", async () => {
  const host = createMockHost({
    app: { capabilities: ["runs:read"] },
    responses: { "workflow.run.search": { data: { total: 7 } } },
  });
  const { client, session } = await connectApp({}, host.port);
  assertEquals(session.app.capabilities, ["runs:read"]);
  assertEquals(await client.request("workflow.run.search"), {
    data: { total: 7 },
  });
});

Deno.test("createMockHost: sends the page URL and path, and records accepted moves", async () => {
  const host = createMockHost({
    path: "/runs/1",
    pageUrl: "https://serve.example/apps/@mock/app",
  });
  const { session, transport } = await connectApp({}, host.port);
  assertEquals(session.path, "/runs/1");
  assertEquals(session.pageUrl, "https://serve.example/apps/@mock/app");
  const navigate = (path: string) => transport.post({ kind: "navigate", path });
  const link = appLink({ pageUrl: session.pageUrl, navigate }, "/runs/2");
  assertEquals(link.href, "https://serve.example/apps/@mock/app/runs/2");
  navigate("/runs/2");
  navigate("/../vaults");
  await new Promise((resolve) => queueMicrotask(() => resolve(undefined)));
  assertEquals(host.navigations, ["/runs/2"]);
});

Deno.test("createMockHost: records whether each move replaced the entry", async () => {
  const host = createMockHost();
  const { session, transport } = await connectApp({}, host.port);
  assertEquals(session.features.includes("navigation-guard"), true);
  transport.post({ kind: "navigate", path: "/a" });
  transport.post({ kind: "navigate", path: "/a/b", replace: true });
  await settle();
  assertEquals(host.moves, [
    { path: "/a", replace: false },
    { path: "/a/b", replace: true },
  ]);
  assertEquals(host.navigations, ["/a", "/a/b"]);
});

Deno.test("createMockHost: a refused move snaps the app back to the host's path", async () => {
  const paths: string[] = [];
  const host = createMockHost({ path: "/start" });
  const { transport } = await connectApp(
    { onPath: (path) => paths.push(path) },
    host.port,
  );
  transport.post({ kind: "navigate", path: "/ok" });
  transport.post({ kind: "navigate", path: "/../vaults" });
  await settle();
  assertEquals(paths, ["/ok"]);
});

Deno.test("createMockHost: setPath plays Back into the app", async () => {
  const paths: string[] = [];
  const host = createMockHost();
  await connectApp({ onPath: (path) => paths.push(path) }, host.port);
  host.setPath("/earlier");
  await settle();
  assertEquals(paths, ["/earlier"]);
});

Deno.test("createMockHost: keeps the app's last unsaved report", async () => {
  const host = createMockHost();
  const { transport } = await connectApp({}, host.port);
  assertEquals(host.unsaved, false);
  transport.post({ kind: "unsaved", unsaved: true });
  await settle();
  assertEquals(host.unsaved, true);
  transport.post({ kind: "unsaved", unsaved: false });
  await settle();
  assertEquals(host.unsaved, false);
});

Deno.test("createMockHost: without a page URL the session has none", async () => {
  const { session } = await connectApp({}, createMockHost().port);
  assertEquals(session.pageUrl, undefined);
});

Deno.test("createMockHost: an app reading at start waits for a late connection", async () => {
  const host = createMockHost({
    app: { capabilities: ["catalog:read"] },
    connected: false,
    responses: { "workflow.search": { data: { workflows: [] } } },
  });
  const states: boolean[] = [];
  const { client, session } = await connectApp(
    { onConnection: (up) => states.push(up) },
    host.port,
  );
  assertEquals(session.connected, false);
  let answered = false;
  const reply = client.request("workflow.search").then((value) => {
    answered = true;
    return value;
  });
  await settle();
  assertEquals(answered, false);
  host.setConnected(true);
  assertEquals(await reply, { data: { workflows: [] } });
  assertEquals(states, [true]);
});

Deno.test("createMockHost: a refused request is refused even before it connects", async () => {
  const host = createMockHost({ connected: false });
  const { client } = await connectApp({}, host.port);
  let message = "";
  await client.request("data.query").catch((error: Error) => {
    message = error.message;
  });
  assertEquals(message, "This app has no capability that allows data.query.");
});

Deno.test("createMockHost: dropping the connection ends an open stream", async () => {
  const host = createMockHost({
    app: { run: ["nightly"] },
    streams: {
      "workflow.run": async function* () {
        yield { kind: "started", runId: "r1", workflowName: "nightly" };
        await settle();
        host.setConnected(false);
        await settle();
        yield { kind: "job_started", jobId: "build" };
      },
    },
  });
  const { client } = await connectApp({}, host.port);
  const kinds: string[] = [];
  let failure = "";
  try {
    for await (
      const event of client.workflowRunStream({ workflowIdOrName: "nightly" })
    ) {
      kinds.push(event.kind);
    }
  } catch (error) {
    failure = (error as Error).message;
  }
  assertEquals(kinds, ["started"]);
  assertEquals(failure, "WebSocket closed");
});

Deno.test("connectApp: a refused request rejects with the host's reason", async () => {
  const host = createMockHost();
  const { client } = await connectApp({}, host.port);
  let message = "";
  await client.request("data.query").catch((error: Error) => {
    message = error.message;
  });
  assertEquals(message, "This app has no capability that allows data.query.");
});

Deno.test("connectApp: theme and health reach their listeners", async () => {
  const host = createMockHost();
  const themes: string[] = [];
  const snapshots: unknown[] = [];
  await connectApp({
    onTheme: (theme) => themes.push(theme.mode),
    onHealth: (snapshot) => snapshots.push(snapshot),
  }, host.port);
  host.sendTheme({ mode: "dark", tokens: {} });
  host.sendHealth({ activeRuns: [] });
  await new Promise<void>((resolve) => queueMicrotask(resolve));
  await new Promise<void>((resolve) => queueMicrotask(resolve));
  assertEquals(themes, ["dark"]);
  assertEquals(snapshots, [{ activeRuns: [] }]);
});

Deno.test("connectApp: two mounts in one window share one port", async () => {
  // StrictMode mounts twice; a second request would lose the first port.
  const posted: unknown[] = [];
  const parent = { postMessage: (message: unknown) => posted.push(message) };
  Object.defineProperty(globalThis, "parent", {
    value: parent,
    configurable: true,
  });
  try {
    const connect = createAppConnector();
    const first = connect();
    const second = connect();
    assertEquals(first, second);
    await Promise.resolve();
    assertEquals(posted, [APP_READY_MESSAGE]);
    const host = createMockHost();
    const event = new MessageEvent("message", { data: "x" });
    Object.defineProperty(event, "source", { value: parent });
    Object.defineProperty(event, "ports", { value: [host.port] });
    globalThis.dispatchEvent(event);
    assertEquals((await first).session.app.name, "@mock/app");
  } finally {
    delete (globalThis as { parent?: unknown }).parent;
  }
});

Deno.test("createMockHost: plays a scripted run to its end", async () => {
  const host = createMockHost({
    app: { run: ["nightly"] },
    streams: {
      "workflow.run": [
        { kind: "started", runId: "r1", workflowName: "nightly" },
        { kind: "job_started", jobId: "build" },
        {
          kind: "completed",
          run: {
            id: "r1",
            workflowId: "w",
            workflowName: "nightly",
            status: "succeeded",
            jobs: [],
          },
        },
      ],
    },
  });
  const { client } = await connectApp({}, host.port);
  const kinds: string[] = [];
  for await (
    const event of client.workflowRunStream({ workflowIdOrName: "nightly" })
  ) {
    kinds.push(event.kind);
  }
  assertEquals(kinds, ["started", "job_started", "completed"]);
});

Deno.test("createMockHost: a stream still keeps the app's capabilities", async () => {
  const host = createMockHost({
    streams: { "workflow.run": [{ kind: "started" }] },
  });
  const { client } = await connectApp({}, host.port);
  const stream = client.workflowRunStream({ workflowIdOrName: "nightly" });
  let refused = "";
  try {
    await stream.next();
  } catch (error) {
    refused = (error as { code?: string }).code ?? "";
  }
  assertEquals(refused, "app_capability_denied");
});

const FILES_HOST = () =>
  createMockHost({
    app: { capabilities: ["files:read"], files: ["theme/**", "docs/*.md"] },
    files: {
      "theme/a.css": "body{}",
      "theme/f.woff2": new Uint8Array([0, 255, 1]),
      "theme/latin1.txt": new Uint8Array([0xff, 0xfe]),
      "docs/a.md": "# a",
      "docs/deep/b.md": "# b",
      "README.md": "# repo",
      "theme/.env": "SECRET=1",
    },
  });

async function codeOf(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
    return "none";
  } catch (error) {
    return (error as { code?: string }).code ?? "unknown";
  }
}

Deno.test("createMockHost: files answers readRepoFile as text, bytes and unchanged", async () => {
  const { client } = await connectApp({}, FILES_HOST().port);
  const text = await readRepoFile(client, "theme/a.css");
  assertEquals(text.kind, "text");
  assertEquals(text.text, "body{}");
  const bytes = await readRepoFile(client, "theme/f.woff2", { as: "bytes" });
  assertEquals([...bytes.bytes], [0, 255, 1]);
  const again = await readRepoFile(client, "theme/a.css", {
    ifDigest: text.digest,
  });
  assertEquals(again.kind, "unchanged");
});

Deno.test("createMockHost: files refuses as the broker and serve do", async () => {
  const { client } = await connectApp({}, FILES_HOST().port);
  assertEquals(
    await codeOf(readRepoFile(client, "README.md")),
    "app_capability_denied",
  );
  assertEquals(
    await codeOf(readRepoFile(client, "theme/.env")),
    "app_capability_denied",
  );
  assertEquals(
    await codeOf(readRepoFile(client, "theme/none.css")),
    "file_not_found",
  );
  assertEquals(
    await codeOf(readRepoFile(client, "theme/latin1.txt")),
    "file_not_text",
  );
});

Deno.test("createMockHost: files lists only matches of the app's patterns", async () => {
  const { client } = await connectApp({}, FILES_HOST().port);
  const all = await listRepoFiles(client);
  assertEquals(all.files.map((f) => f.path), [
    "docs/a.md",
    "theme/a.css",
    "theme/f.woff2",
    "theme/latin1.txt",
  ]);
  assertEquals(all.truncated, false);
  const docs = await listRepoFiles(client, { patterns: ["docs/*.md"] });
  assertEquals(docs.files.map((f) => f.path), ["docs/a.md"]);
});

Deno.test("createMockHost: without clipboard it plays a dashboard that cannot copy", async () => {
  const host = createMockHost({ app: { capabilities: ["clipboard:write"] } });
  const { session } = await connectApp({}, host.port);
  assertEquals(session.features.includes("clipboard-write"), false);
});

Deno.test("createMockHost: an app asks model.get for the lifecycle graph and reads it", async () => {
  const asked: unknown[] = [];
  const graph = {
    owner: "@acme/change",
    states: ["draft", "approved"],
    initial: "draft",
    final: ["approved"],
    transitions: [{ method: "approve", from: ["draft"], to: "approved" }],
    methodsWithoutTransition: [],
    transitionsWithoutMethod: [],
  };
  const host = createMockHost({
    app: { capabilities: ["catalog:read"] },
    responses: {
      "model.get": (payload: unknown) => {
        asked.push(payload);
        return {
          data: {
            lifecycle: {
              state: "draft",
              since: null,
              isFinal: false,
              allowedMethods: [],
              graph,
            },
          },
        };
      },
    },
  });
  const { client } = await connectApp({}, host.port);
  const reply = await client.request("model.get", {
    modelIdOrName: "change-1",
    withLifecycleGraph: true,
  });
  assertEquals(asked, [{
    modelIdOrName: "change-1",
    withLifecycleGraph: true,
  }]);
  const lifecycle = (reply as {
    data: { lifecycle?: { graph?: { states: string[] } } };
  }).data.lifecycle;
  assertEquals(lifecycle?.graph?.states, ["draft", "approved"]);
});

Deno.test("createMockHost: an app with data:read reads model.lifecycle.history, and one without is refused", async () => {
  const asked: unknown[] = [];
  const history = {
    modelId: "id-1",
    modelName: "change-1",
    modelType: "@acme/change",
    records: [{
      version: 2,
      state: "approved",
      previousState: "in_review",
      method: "approve",
      setByHand: false,
      transitionedAt: "2026-12-17T00:00:00.000Z",
    }],
    nextBefore: 2,
  };
  const reader = createMockHost({
    app: { capabilities: ["data:read"] },
    responses: {
      "model.lifecycle.history": (payload: unknown) => {
        asked.push(payload);
        return { data: history };
      },
    },
  });
  const { client } = await connectApp({}, reader.port);
  const reply = await client.request("model.lifecycle.history", {
    modelIdOrName: "change-1",
    limit: 1,
  });
  assertEquals(asked, [{ modelIdOrName: "change-1", limit: 1 }]);
  const data = (reply as {
    data: { records: { version: number }[]; nextBefore?: number };
  }).data;
  assertEquals(data.records[0].version, 2);
  assertEquals(data.nextBefore, 2);

  const catalogOnly = createMockHost({
    app: { capabilities: ["catalog:read"] },
  });
  const refused = (await connectApp({}, catalogOnly.port)).client;
  let message = "";
  await refused.request("model.lifecycle.history", {
    modelIdOrName: "change-1",
  }).catch((error: Error) => {
    message = error.message;
  });
  assertEquals(
    message,
    "This app has no capability that allows model.lifecycle.history.",
  );
});

Deno.test("createMockHost: without downloads it plays a dashboard that cannot start any", async () => {
  const host = createMockHost({ app: { capabilities: ["downloads:write"] } });
  const { session } = await connectApp({}, host.port);
  assertEquals(session.features.includes("download"), false);
});
