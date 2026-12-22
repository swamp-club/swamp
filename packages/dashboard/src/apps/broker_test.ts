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

import { assert, assertEquals } from "@std/assert";
import { appBridgeConformanceSuite } from "../../../testing/app_bridge_conformance.ts";
import type {
  BridgeFrame,
  BridgePort,
  HostMessage,
} from "../../../app-sdk/bridge.ts";
import {
  APP_RUN_TAG,
  AppBroker,
  type BrokerHost,
  MIN_NAVIGATION_GAP_MS,
} from "./broker.ts";
import {
  type FakeAudioMedia,
  fakeAudioMedia,
  fakeTimers,
} from "./audio_media_test_helpers.ts";
import type { HostClipboard } from "./host_clipboard.ts";
import type { HostDownload } from "./host_download.ts";
import type { MockDownload } from "../../../app-sdk/mock_host.ts";
import { AppConnection } from "./app_connection.ts";
import type { SocketHandlers, Timers } from "../client/connection.ts";

interface Sent {
  frame: BridgeFrame;
  onFrame(frame: BridgeFrame): void;
}

/** Delivery is on microtasks, so this runs everything already sent. */
async function drain(): Promise<void> {
  for (let i = 0; i < 20; i++) await Promise.resolve();
}

function fakePair(): { app: BridgePort; host: BridgePort } {
  const make = (): BridgePort & { peer?: BridgePort } => ({
    onmessage: null,
    postMessage(message) {
      queueMicrotask(() => this.peer?.onmessage?.({ data: message }));
    },
    close() {},
  });
  const app = make();
  const host = make();
  app.peer = host;
  host.peer = app;
  return { app, host };
}

function setup(
  grant: {
    capabilities: string[];
    run: string[];
    methods?: { behavior?: string; type: string; methods: string[] }[];
    files?: string[];
  },
  overrides: Partial<BrokerHost> = {},
  extra: { navigationTimers?: Timers } = {},
) {
  const { app, host } = fakePair();
  const sent: Sent[] = [];
  const received: HostMessage[] = [];
  app.onmessage = (event) => received.push(event.data as HostMessage);
  const broker = new AppBroker(host, {
    app: {
      name: "@acme/cost",
      title: "Cost",
      local: false,
      methods: [],
      ...grant,
    },
    theme: { mode: "light", tokens: {} },
    connected: true,
    path: "/",
    ...extra,
    host: {
      sendFrame: (frame, onFrame) => sent.push({ frame, onFrame }),
      isHttpRead: () => false,
      request: () => Promise.resolve({}),
      subscribeHealth: () => () => {},
      navigate: () => {},
      close: () => {},
      ...overrides,
    },
  });
  const post = (frame: BridgeFrame) => {
    app.postMessage({ kind: "frame", frame });
    return drain();
  };
  const framesFor = (id: string) =>
    received.flatMap((message) =>
      message.kind === "frame" && message.frame.id === id ? [message.frame] : []
    );
  return { app, broker, sent, received, post, framesFor };
}

appBridgeConformanceSuite({
  name: "broker",
  start: (grant, replies) => {
    const { app, host } = fakePair();
    new AppBroker(host, {
      app: {
        name: "@acme/cost",
        title: "Cost",
        local: false,
        capabilities: grant.capabilities,
        run: grant.run,
        methods: grant.methods ?? [],
        files: grant.files ?? [],
      },
      theme: { mode: "light", tokens: {} },
      connected: true,
      path: "/",
      host: {
        sendFrame: (frame, onFrame) =>
          onFrame({
            type: frame.type,
            id: frame.id,
            payload: replies[frame.type],
          }),
        isHttpRead: () => false,
        request: () => Promise.resolve({}),
        subscribeHealth: () => () => {},
        navigate: () => {},
        close: () => {},
      },
    });
    return app;
  },
  startRecording: (grant) => {
    const { app, host } = fakePair();
    new AppBroker(host, {
      app: {
        name: "@acme/voice",
        title: "Voice",
        local: false,
        capabilities: grant.capabilities,
        run: grant.run,
        methods: [],
      },
      theme: { mode: "light", tokens: {} },
      connected: true,
      path: "/",
      audio: { media: fakeAudioMedia(), timers: fakeTimers() },
      host: {
        sendFrame: () => {},
        isHttpRead: () => false,
        request: () => Promise.resolve({}),
        subscribeHealth: () => () => {},
        navigate: () => {},
        close: () => {},
      },
    });
    return app;
  },
  startDisconnected: (grant, replies) => {
    const { app, host } = fakePair();
    let socketHandlers: SocketHandlers | null = null;
    let broker: AppBroker | null = null;
    // as AppFrame wires it: the app's own socket, its state reaching the broker
    const connection = new AppConnection({
      ...fakeTimers(),
      createSocket: (_protocols, handlers) => {
        socketHandlers = handlers;
        return {
          send: (data) => {
            const frame = JSON.parse(data) as BridgeFrame;
            queueMicrotask(() =>
              handlers.onMessage(JSON.stringify({
                type: frame.type,
                id: frame.id,
                payload: replies[frame.type],
              }))
            );
          },
          close: () => {},
        };
      },
      probe: () => Promise.resolve(200),
      fetchAuthInfo: () => Promise.resolve(null),
      readOverHttp: () => Promise.resolve({ kind: "route_missing" }),
    }, (connected) => broker?.setConnected(connected));
    broker = new AppBroker(host, {
      app: {
        name: "@acme/cost",
        title: "Cost",
        local: false,
        capabilities: grant.capabilities,
        run: grant.run,
        methods: grant.methods ?? [],
        files: grant.files ?? [],
      },
      theme: { mode: "light", tokens: {} },
      connected: connection.connected,
      path: "/",
      host: {
        sendFrame: (frame, onFrame) => connection.sendFrame(frame, onFrame),
        isHttpRead: () => false,
        request: (type, payload) => connection.request(type, payload),
        subscribeHealth: () => () => {},
        navigate: () => {},
        close: () => connection.close(),
      },
    });
    connection.start({ token: null, authMode: "none" });
    return { port: app, connect: () => socketHandlers?.onOpen() };
  },
  startClipboard: (grant, { personAction }) => {
    const { broker: _broker, app, copied } = setupClipboard(
      grant.capabilities,
      { personActed: () => personAction },
    );
    return { port: app, copied: () => copied };
  },
  startDownloads: (grant, { personAction }) => {
    const { app, started } = setupDownloads(grant.capabilities, {
      mayStart: () => personAction,
    });
    return { port: app, downloads: () => started };
  },
});

Deno.test("AppBroker: a reply returns under the app's own id", async () => {
  const { sent, post, framesFor } = setup({
    capabilities: ["runs:read"],
    run: [],
  });
  await post({ type: "workflow.run.search", id: "a" });
  assert(sent[0].frame.id !== "a");
  sent[0].onFrame({
    type: "workflow.run.search",
    id: sent[0].frame.id,
    payload: 1,
  });
  await drain();
  assertEquals(framesFor("a")[0].payload, 1);
});

Deno.test("AppBroker: federation:read lets federation.member.list through; without it the app is refused", async () => {
  const allowed = setup({ capabilities: ["federation:read"], run: [] });
  await allowed.post({ type: "federation.member.list", id: "a" });
  assertEquals(allowed.sent.length, 1);
  assertEquals(allowed.sent[0].frame.type, "federation.member.list");

  const refused = setup({ capabilities: ["data:read"], run: [] });
  await refused.post({ type: "federation.member.list", id: "b" });
  assertEquals(refused.sent.length, 0);
  assertEquals(
    (refused.framesFor("b")[0].error as { code: string }).code,
    "app_capability_denied",
  );

  const removal = setup({ capabilities: ["federation:read"], run: [] });
  await removal.post({
    type: "federation.member.remove",
    id: "c",
    payload: { name: "edge-1" },
  });
  assertEquals(removal.sent.length, 0);
});

Deno.test("AppBroker: an id the app picks never travels, so it cannot name a run", async () => {
  const runId = crypto.randomUUID();
  const { sent, post } = setup({ capabilities: ["runs:read"], run: [] });
  await post({ type: "workflow.run.search", id: runId });
  await post({ type: "cancel", id: runId });
  assertEquals(sent.length, 2);
  for (const { frame } of sent) {
    assert(frame.id !== runId);
    assert(frame.id.startsWith("app:"), frame.id);
  }
});

Deno.test("AppBroker: a reused id still in flight is refused", async () => {
  const { sent, post, framesFor } = setup({
    capabilities: ["runs:read"],
    run: [],
  });
  await post({ type: "workflow.run.search", id: "a" });
  await post({ type: "workflow.run.search", id: "a" });
  assertEquals(sent.length, 1);
  assertEquals(framesFor("a")[0].error?.code, "duplicate_id");
});

Deno.test("AppBroker: a cancel naming anything but its own request is dropped", async () => {
  const { sent, post } = setup({ capabilities: ["runs:read"], run: [] });
  await post({ type: "cancel", id: "someone-elses-run-id" });
  assertEquals(sent.length, 0);
});

Deno.test("AppBroker: a cancel of its own request goes out under the real id", async () => {
  const { sent, post } = setup({ capabilities: ["runs:read"], run: [] });
  await post({ type: "workflow.run.search", id: "a" });
  await post({ type: "cancel", id: "a" });
  assertEquals(sent[1].frame, { type: "cancel", id: sent[0].frame.id });
});

Deno.test("AppBroker: serve's own request limit reaches the app unchanged", async () => {
  // serve's per-socket MAX_ACTIVE_REQUESTS bounds the app alone
  const limit = 100;
  let active = 0;
  const forwarded: BridgeFrame[] = [];
  const { post, framesFor } = setup({ capabilities: ["runs:read"], run: [] }, {
    sendFrame: (frame, onFrame) => {
      forwarded.push(frame);
      if (active >= limit) {
        onFrame({
          type: "error",
          id: frame.id,
          error: { code: "too_many_requests", message: "limit: 100" },
        });
        return;
      }
      active++;
    },
  });
  for (let i = 0; i <= limit; i++) {
    await post({ type: "workflow.run.search", id: `r${i}` });
  }
  assertEquals(forwarded.length, limit + 1);
  assertEquals(framesFor(`r${limit - 1}`).length, 0);
  assertEquals(framesFor(`r${limit}`), [{
    type: "error",
    id: `r${limit}`,
    error: { code: "too_many_requests", message: "limit: 100" },
  }]);
});

Deno.test("AppBroker: a cancel ends the app's request and frees its id", async () => {
  const { sent, post, framesFor } = setup({
    capabilities: ["runs:read"],
    run: [],
  });
  for (let i = 0; i < 3; i++) {
    await post({ type: "workflow.run.search", id: "a" });
    await post({ type: "cancel", id: "a" });
  }
  assertEquals(framesFor("a").at(-1)?.error?.code, "cancelled");
  assertEquals(
    sent.filter((entry) => entry.frame.type !== "cancel").length,
    3,
  );
});

Deno.test("AppBroker: a cancel of an HTTP read sends nothing", async () => {
  const { sent, post, framesFor } = setup(
    { capabilities: ["data:read"], run: [] },
    {
      isHttpRead: () => true,
      request: () => new Promise(() => {}),
    },
  );
  await post({ type: "data.get", id: "r" });
  await post({ type: "cancel", id: "r" });
  assertEquals(sent.length, 0);
  assertEquals(framesFor("r").length, 0);
});

Deno.test("AppBroker: an app's data.query never asks for its reply in parts", async () => {
  const requested: unknown[] = [];
  const { post, framesFor } = setup(
    { capabilities: ["data:read"], run: [] },
    {
      isHttpRead: () => true,
      request: (_type, payload) => {
        requested.push(payload);
        return Promise.resolve({ data: {} });
      },
    },
  );
  await post({
    type: "data.query",
    id: "q",
    payload: { predicate: "true", limit: 5, inParts: true },
  });
  assertEquals(requested, [{ predicate: "true", limit: 5 }]);
  assertEquals(framesFor("q").map((frame) => frame.payload), [{ data: {} }]);
});

Deno.test("AppBroker: an app's data.get never asks for its content in parts", async () => {
  const requested: unknown[] = [];
  const { post, framesFor } = setup(
    { capabilities: ["data:read"], run: [] },
    {
      isHttpRead: () => true,
      request: (_type, payload) => {
        requested.push(payload);
        return Promise.resolve({ data: {} });
      },
    },
  );
  await post({
    type: "data.get",
    id: "g",
    payload: { modelIdOrName: "m", dataName: "d", inParts: true },
  });
  assertEquals(requested, [{ modelIdOrName: "m", dataName: "d" }]);
  assertEquals(framesFor("g").map((frame) => frame.payload), [{ data: {} }]);
});

Deno.test("AppBroker: an app's data.get keeps its behavior type", async () => {
  const requested: unknown[] = [];
  const { post } = setup(
    { capabilities: ["data:read"], run: [] },
    {
      isHttpRead: () => true,
      request: (_type, payload) => {
        requested.push(payload);
        return Promise.resolve({ data: {} });
      },
    },
  );
  await post({
    type: "data.get",
    id: "g",
    payload: {
      modelIdOrName: "edge-1",
      modelType: "swamp/serve-share",
      dataName: "d",
    },
  });
  assertEquals(requested, [{
    modelIdOrName: "edge-1",
    modelType: "swamp/serve-share",
    dataName: "d",
  }]);
});

Deno.test("AppBroker: a late reply never settles a reused id", async () => {
  const replies: ((value: unknown) => void)[] = [];
  const { broker, post, framesFor } = setup(
    { capabilities: ["data:read"], run: [] },
    {
      isHttpRead: () => true,
      request: () => new Promise((resolve) => replies.push(resolve)),
    },
  );
  await post({ type: "data.get", id: "a" });
  broker.setConnected(false);
  await post({ type: "data.get", id: "a" });
  replies[0]("old");
  await drain();
  assertEquals(
    framesFor("a").filter((frame) => frame.payload === "old").length,
    0,
  );
});

Deno.test("AppBroker: closing closes the app's socket once", async () => {
  let closed = 0;
  const { broker, sent, post, framesFor } = setup({
    capabilities: ["runs:read"],
    run: [],
  }, {
    close: () => {
      closed++;
    },
  });
  await post({ type: "workflow.run.search", id: "a" });
  broker.close();
  broker.close();
  assertEquals(closed, 1);
  // serve ends what was in flight when the socket closes
  assertEquals(sent.length, 1);
  sent[0].onFrame({
    type: "workflow.run.search",
    id: sent[0].frame.id,
    payload: 1,
  });
  await drain();
  assertEquals(framesFor("a").length, 0);
});

Deno.test("AppBroker: a run carries only what an app may choose", async () => {
  const { sent, post } = setup({ capabilities: [], run: ["@acme/nightly"] });
  await post({
    type: "workflow.run",
    id: "a",
    payload: {
      workflowIdOrName: "@acme/nightly",
      inputs: { day: "mon" },
      skipAllChecks: true,
      skipCheckNames: ["x"],
      skipAllReports: true,
      noSupersede: true,
      lockHolderTokens: "stolen",
    },
  });
  assertEquals(sent[0].frame.payload, {
    workflowIdOrName: "@acme/nightly",
    inputs: { day: "mon" },
    runtimeTags: { [APP_RUN_TAG]: "@acme/cost" },
  });
});

Deno.test("AppBroker: init carries the page URL only when the dashboard gives one", async () => {
  const initOf = async (pageUrl?: string) => {
    const { app, host } = fakePair();
    const received: HostMessage[] = [];
    app.onmessage = (event) => received.push(event.data as HostMessage);
    new AppBroker(host, {
      app: {
        name: "@acme/cost",
        title: "Cost",
        local: false,
        capabilities: [],
        run: [],
        methods: [],
      },
      theme: { mode: "light", tokens: {} },
      connected: true,
      path: "/runs/1",
      ...(pageUrl === undefined ? {} : { pageUrl }),
      host: {
        sendFrame: () => {},
        isHttpRead: () => false,
        request: () => Promise.resolve({}),
        subscribeHealth: () => () => {},
        navigate: () => {},
        close: () => {},
      },
    });
    await drain();
    const init = received[0];
    assert(init?.kind === "init");
    return init;
  };
  const given = await initOf("https://serve.example/apps/@acme/cost");
  assertEquals(given.pageUrl, "https://serve.example/apps/@acme/cost");
  assertEquals(given.path, "/runs/1");
  assertEquals("pageUrl" in await initOf(), false);
});

Deno.test("AppBroker: navigation is checked and rate limited", async () => {
  const went: string[] = [];
  let now = 10_000;
  const { app } = setup({ capabilities: [], run: [] }, {
    navigate: (path) => went.push(path),
    now: () => now,
  });
  app.postMessage({ kind: "navigate", path: "/../vaults" });
  app.postMessage({ kind: "navigate", path: "/one" });
  app.postMessage({ kind: "navigate", path: "/two" });
  await drain();
  now += MIN_NAVIGATION_GAP_MS;
  app.postMessage({ kind: "navigate", path: "/three" });
  await drain();
  assertEquals(went, ["/one", "/three"]);
});

Deno.test("AppBroker: a move adds a history entry unless the app asks to replace", async () => {
  const went: [string, boolean][] = [];
  let now = 10_000;
  const { app } = setup({ capabilities: [], run: [] }, {
    navigate: (path, replace) => went.push([path, replace]),
    now: () => now,
  });
  app.postMessage({ kind: "navigate", path: "/one" });
  await drain();
  now += MIN_NAVIGATION_GAP_MS;
  app.postMessage({ kind: "navigate", path: "/one/detail", replace: true });
  await drain();
  assertEquals(went, [["/one", false], ["/one/detail", true]]);
});

Deno.test("AppBroker: a path outside the app puts the app back on the host's path", async () => {
  const { app, broker, received } = setup({ capabilities: [], run: [] });
  await drain();
  received.length = 0;
  app.postMessage({ kind: "navigate", path: "/../vaults" });
  await drain();
  broker.setPath("/back");
  app.postMessage({ kind: "navigate", path: "/%zz" });
  await drain();
  assertEquals(received, [
    { kind: "path", path: "/" },
    { kind: "path", path: "/back" },
    { kind: "path", path: "/back" },
  ]);
});

Deno.test("AppBroker: a redirect right after a push waits out the gap, then replaces", async () => {
  const went: [string, boolean][] = [];
  const timers = fakeTimers();
  const { app, received } = setup({ capabilities: [], run: [] }, {
    navigate: (path, replace) => went.push([path, replace]),
    now: () => 10_000,
  }, { navigationTimers: timers });
  await drain();
  received.length = 0;
  app.postMessage({ kind: "navigate", path: "/runs/42" });
  app.postMessage({ kind: "navigate", path: "/runs/42/steps", replace: true });
  await drain();
  assertEquals(went, [["/runs/42", false]]);
  assertEquals(received, []);
  timers.fire();
  assertEquals(went, [["/runs/42", false], ["/runs/42/steps", true]]);
});

Deno.test("AppBroker: the host echoing the app's own move keeps a held redirect", async () => {
  const went: [string, boolean][] = [];
  const timers = fakeTimers();
  const { app, broker, received } = setup({ capabilities: [], run: [] }, {
    navigate: (path, replace) => went.push([path, replace]),
    now: () => 10_000,
  }, { navigationTimers: timers });
  await drain();
  received.length = 0;
  app.postMessage({ kind: "navigate", path: "/old" });
  app.postMessage({ kind: "navigate", path: "/", replace: true });
  await drain();
  broker.setPath("/old");
  await drain();
  assertEquals(received, []);
  timers.fire();
  assertEquals(went, [["/old", false], ["/", true]]);
});

Deno.test("AppBroker: a path outside the app while a move is held snaps back to the held move", async () => {
  const went: string[] = [];
  const timers = fakeTimers();
  const { app, received } = setup({ capabilities: [], run: [] }, {
    navigate: (path) => went.push(path),
    now: () => 10_000,
  }, { navigationTimers: timers });
  await drain();
  received.length = 0;
  app.postMessage({ kind: "navigate", path: "/a" });
  app.postMessage({ kind: "navigate", path: "/b" });
  app.postMessage({ kind: "navigate", path: "/../x" });
  await drain();
  assertEquals(received, [{ kind: "path", path: "/b" }]);
  timers.fire();
  assertEquals(went, ["/a", "/b"]);
});

Deno.test("AppBroker: moves inside the gap become one, a push if any pushed", async () => {
  const went: [string, boolean][] = [];
  const timers = fakeTimers();
  const { app } = setup({ capabilities: [], run: [] }, {
    navigate: (path, replace) => went.push([path, replace]),
    now: () => 10_000,
  }, { navigationTimers: timers });
  app.postMessage({ kind: "navigate", path: "/a" });
  app.postMessage({ kind: "navigate", path: "/b" });
  app.postMessage({ kind: "navigate", path: "/c", replace: true });
  await drain();
  assertEquals(timers.pending, 1);
  timers.fire();
  assertEquals(went, [["/a", false], ["/c", false]]);
});

Deno.test("AppBroker: a held move is dropped when the person moves or the app closes", async () => {
  const went: string[] = [];
  const timers = fakeTimers();
  const { app, broker } = setup({ capabilities: [], run: [] }, {
    navigate: (path) => went.push(path),
    now: () => 10_000,
  }, { navigationTimers: timers });
  app.postMessage({ kind: "navigate", path: "/a" });
  app.postMessage({ kind: "navigate", path: "/b" });
  await drain();
  broker.setPath("/earlier");
  assertEquals(timers.pending, 0);
  app.postMessage({ kind: "navigate", path: "/c" });
  await drain();
  broker.close();
  timers.fire();
  assertEquals(went, ["/a"]);
});

Deno.test("AppBroker: offers the guard only when the host can hear unsaved changes", async () => {
  const without = setup({ capabilities: [], run: [] });
  const withGuard = setup({ capabilities: [], run: [] }, {
    setUnsaved: () => {},
  });
  await drain();
  const featuresOf = (received: HostMessage[]) => {
    const init = received[0];
    assert(init?.kind === "init");
    return init.features ?? [];
  };
  assertEquals(
    featuresOf(without.received).includes("navigation-guard"),
    false,
  );
  assertEquals(
    featuresOf(withGuard.received).includes("navigation-guard"),
    true,
  );
});

Deno.test("AppBroker: passes unsaved changes on only when they change", async () => {
  const heard: boolean[] = [];
  const { app } = setup({ capabilities: [], run: [] }, {
    setUnsaved: (unsaved) => heard.push(unsaved),
  });
  for (const unsaved of [false, true, true, false, false, true]) {
    app.postMessage({ kind: "unsaved", unsaved });
  }
  await drain();
  assertEquals(heard, [true, false, true]);
});

Deno.test("AppBroker: closing clears the guard the app held", async () => {
  const heard: boolean[] = [];
  const { app, broker } = setup({ capabilities: [], run: [] }, {
    setUnsaved: (unsaved) => heard.push(unsaved),
  });
  app.postMessage({ kind: "unsaved", unsaved: true });
  await drain();
  broker.close();
  app.postMessage({ kind: "unsaved", unsaved: true });
  await drain();
  assertEquals(heard, [true, false]);
});

Deno.test("AppBroker: closing a clean app reports nothing", async () => {
  const heard: boolean[] = [];
  const { broker } = setup({ capabilities: [], run: [] }, {
    setUnsaved: (unsaved) => heard.push(unsaved),
  });
  broker.close();
  await drain();
  assertEquals(heard, []);
});

Deno.test("AppBroker: a run is tagged and claims no locks", async () => {
  const { sent, post } = setup({ capabilities: [], run: ["@acme/nightly"] });
  await post({
    type: "workflow.run",
    id: "a",
    payload: {
      workflowIdOrName: "@acme/nightly",
      lockHolderTokens: "stolen",
      runtimeTags: { team: "cost" },
    },
  });
  const payload = sent[0].frame.payload as Record<string, unknown>;
  assertEquals(payload.lockHolderTokens, undefined);
  assertEquals(payload.runtimeTags, {
    team: "cost",
    [APP_RUN_TAG]: "@acme/cost",
  });
});

Deno.test("AppBroker: an app cannot overwrite its run tag", async () => {
  const { sent, post } = setup({ capabilities: [], run: ["@acme/nightly"] });
  await post({
    type: "workflow.run",
    id: "a",
    payload: {
      workflowIdOrName: "@acme/nightly",
      runtimeTags: { [APP_RUN_TAG]: "@acme/other" },
    },
  });
  const payload = sent[0].frame.payload as Record<string, unknown>;
  assertEquals(
    (payload.runtimeTags as Record<string, string>)[APP_RUN_TAG],
    "@acme/cost",
  );
});

Deno.test("AppBroker: events stream until a terminal frame", async () => {
  const { sent, post, framesFor } = setup({
    capabilities: [],
    run: ["@acme/nightly"],
  });
  await post({
    type: "workflow.run",
    id: "a",
    payload: { workflowIdOrName: "@acme/nightly" },
  });
  const id = sent[0].frame.id;
  sent[0].onFrame({ type: "event", id, event: { kind: "started" } });
  sent[0].onFrame({ type: "event", id, event: { kind: "completed" } });
  sent[0].onFrame({ type: "done", id });
  await drain();
  assertEquals(framesFor("a").map((frame) => frame.type), [
    "event",
    "event",
    "done",
  ]);
});

Deno.test("AppBroker: an attach keeps streaming past run.attached", async () => {
  const { sent, post, framesFor } = setup({
    capabilities: ["runs:read"],
    run: [],
  });
  await post({ type: "run.attach", id: "a", payload: { runId: "r1" } });
  const id = sent[0].frame.id;
  sent[0].onFrame({
    type: "run.attached",
    id,
    payload: { runId: "r1", kind: "workflow-run", startedAt: "t" },
  });
  sent[0].onFrame({ type: "event", id, event: { kind: "job_started" } });
  sent[0].onFrame({ type: "done", id });
  await drain();
  assertEquals(framesFor("a").map((frame) => frame.type), [
    "run.attached",
    "event",
    "done",
  ]);
});

Deno.test("AppBroker: a data subscription stays open across pages until cancelled", async () => {
  const { sent, post, framesFor } = setup({
    capabilities: ["data:read"],
    run: [],
  });
  await post({
    type: "data.subscribe",
    id: "s",
    payload: { behaviors: ["board"] },
  });
  const id = sent[0].frame.id;
  const page = (cursor: number) => ({
    type: "data.subscribe",
    id,
    payload: { changes: [], cursor, head: cursor, done: false },
  });
  sent[0].onFrame(page(1));
  sent[0].onFrame(page(2));
  await drain();
  assertEquals(framesFor("s").length, 2);
  await post({ type: "cancel", id: "s" });
  assertEquals(sent.at(-1)?.frame, { type: "cancel", id });
  sent[0].onFrame(page(3));
  await drain();
  assertEquals(framesFor("s").map((frame) => frame.type), [
    "data.subscribe",
    "data.subscribe",
    "error",
  ]);
});

Deno.test("AppBroker: a data subscription needs data:read", async () => {
  const { sent, post, framesFor } = setup({ capabilities: [], run: [] });
  await post({ type: "data.subscribe", id: "s", payload: {} });
  assertEquals(sent.length, 0);
  assertEquals(framesFor("s")[0].type, "error");
});

Deno.test("AppBroker: attaching to a run needs runs:read", async () => {
  const { sent, post, framesFor } = setup({ capabilities: [], run: [] });
  await post({ type: "run.attach", id: "a", payload: { runId: "r1" } });
  assertEquals(sent.length, 0);
  assertEquals(framesFor("a")[0].type, "error");
});

Deno.test("AppBroker: large reads go through the HTTP route", async () => {
  const calls: string[] = [];
  const { sent, post, framesFor } = setup(
    { capabilities: ["data:read"], run: [] },
    {
      isHttpRead: () => true,
      request: (type) => {
        calls.push(type);
        return Promise.resolve({ data: 1 });
      },
    },
  );
  await post({ type: "data.get", id: "a" });
  await drain();
  assertEquals(calls, ["data.get"]);
  assertEquals(sent.length, 0);
  assertEquals(framesFor("a")[0].payload, { data: 1 });
});

Deno.test("AppBroker: a lost socket fails what is in flight", async () => {
  const { broker, post, framesFor } = setup({
    capabilities: ["runs:read"],
    run: [],
  });
  await post({ type: "workflow.run.search", id: "a" });
  broker.setConnected(false);
  await drain();
  assertEquals(framesFor("a")[0].error?.code, "disconnected");
});

Deno.test("AppBroker: health needs its capability", async () => {
  let subscribed = 0;
  const { app } = setup({ capabilities: [], run: [] }, {
    subscribeHealth: () => {
      subscribed++;
      return () => {};
    },
  });
  app.postMessage({ kind: "health-subscribe" });
  await drain();
  assertEquals(subscribed, 0);
});

Deno.test("AppBroker: subscribes to health once and stops on close", async () => {
  let open = 0;
  const { app, broker } = setup({ capabilities: ["health:read"], run: [] }, {
    subscribeHealth: () => {
      open++;
      return () => {
        open--;
      };
    },
  });
  app.postMessage({ kind: "health-subscribe" });
  app.postMessage({ kind: "health-subscribe" });
  await drain();
  assertEquals(open, 1);
  broker.close();
  assertEquals(open, 0);
});

Deno.test("AppBroker: health carries workers only with workers:read", async () => {
  const snapshotFor = async (capabilities: string[]) => {
    let push: (snapshot: unknown) => void = () => {};
    const { app, received } = setup({ capabilities, run: [] }, {
      subscribeHealth: (onSnapshot) => {
        push = onSnapshot;
        return () => {};
      },
    });
    app.postMessage({ kind: "health-subscribe" });
    await drain();
    push({ ready: true, workers: [{ name: "gpu-1" }] });
    await drain();
    const message = received.find((m) => m.kind === "health");
    return message?.kind === "health" ? message.snapshot : undefined;
  };
  assertEquals(await snapshotFor(["health:read"]), {
    ready: true,
    workers: [],
  });
  assertEquals(await snapshotFor(["health:read", "workers:read"]), {
    ready: true,
    workers: [{ name: "gpu-1" }],
  });
});

Deno.test("AppBroker: a method's inputs always stay data", async () => {
  const { sent, post } = setup({
    capabilities: [],
    run: [],
    methods: [{ behavior: "plan", type: "@acme/plan", methods: ["setMeta"] }],
  });
  await post({
    type: "model.method.run",
    id: "a",
    payload: {
      modelIdOrName: "plan",
      methodName: "setMeta",
      inputs: { title: "${{ vault.get('x', 'y') }}" },
      literalInputs: false,
      lastEvaluated: true,
      lockHolderTokens: "stolen",
      skipAllChecks: true,
      expectedType: "command/shell",
    },
  });
  assertEquals(sent[0].frame.payload, {
    modelIdOrName: "plan",
    methodName: "setMeta",
    literalInputs: true,
    expectedType: "@acme/plan",
    inputs: { title: "${{ vault.get('x', 'y') }}" },
    runtimeTags: { [APP_RUN_TAG]: "@acme/cost" },
  });
});

Deno.test("AppBroker: a type-wide grant pins its types, never the app's", async () => {
  const pinned = async (methodName: string) => {
    const { sent, post } = setup({
      capabilities: [],
      run: [],
      methods: [
        { type: "@swamp/agent", methods: ["run", "resetHistory"] },
        { type: "@acme/agent", methods: ["run"] },
      ],
    });
    await post({
      type: "model.method.run",
      id: "a",
      payload: {
        modelIdOrName: "helper",
        methodName,
        expectedType: "command/shell",
      },
    });
    return (sent[0].frame.payload as { expectedType?: unknown }).expectedType;
  };
  assertEquals(await pinned("resetHistory"), "@swamp/agent");
  assertEquals(await pinned("run"), ["@swamp/agent", "@acme/agent"]);
});

Deno.test("AppBroker: an app never asks for a stored definition, by either path", async () => {
  for (const type of ["model.get", "workflow.get"]) {
    const payload = { modelIdOrName: "edge", withDefinition: true };
    const socket = setup({ capabilities: ["catalog:read"], run: [] });
    await socket.post({ type, id: "a", payload });
    assertEquals(socket.sent[0].frame.payload, { modelIdOrName: "edge" });

    const asked: unknown[] = [];
    const http = setup({ capabilities: ["catalog:read"], run: [] }, {
      isHttpRead: () => true,
      request: (_type, payload) => {
        asked.push(payload);
        return Promise.resolve({});
      },
    });
    await http.post({ type, id: "a", payload });
    assertEquals(asked, [{ modelIdOrName: "edge" }]);
  }
});

function setupAudio(capabilities: string[], media?: FakeAudioMedia) {
  const { app, host } = fakePair();
  const received: HostMessage[] = [];
  app.onmessage = (event) => received.push(event.data as HostMessage);
  const broker = new AppBroker(host, {
    app: {
      name: "@acme/voice",
      title: "Voice",
      local: false,
      capabilities,
      run: [],
      methods: [],
    },
    theme: { mode: "light", tokens: {} },
    connected: true,
    path: "/",
    ...(media === undefined ? {} : { audio: { media, timers: fakeTimers() } }),
    host: {
      sendFrame: () => {},
      isHttpRead: () => false,
      request: () => Promise.resolve({}),
      subscribeHealth: () => () => {},
      navigate: () => {},
      close: () => {},
    },
  });
  const send = (message: unknown) => {
    app.postMessage(message);
    return drain();
  };
  const audio = () =>
    received.filter((message) => message.kind.startsWith("audio-record-"));
  return { broker, received, send, audio };
}

Deno.test("AppBroker: init offers recording only when the dashboard can record", async () => {
  const withMedia = setupAudio([], fakeAudioMedia());
  const without = setupAudio([]);
  await drain();
  const features = (received: HostMessage[]) =>
    received[0]?.kind === "init" ? received[0].features : undefined;
  assertEquals(features(withMedia.received), ["audio-record"]);
  assertEquals(features(without.received), []);
});

Deno.test("AppBroker: an app without microphone is denied and the microphone is never asked for", async () => {
  const media = fakeAudioMedia();
  const { send, audio } = setupAudio(["data:read"], media);
  await send({ kind: "audio-record-start", id: "r1" });
  assertEquals(media.opened, 0);
  assertEquals(
    audio().map((m) => m.kind === "audio-record-state" && m.status),
    [
      "denied",
    ],
  );
});

Deno.test("AppBroker: an app with microphone records and receives the bytes", async () => {
  const media = fakeAudioMedia();
  const { send, audio } = setupAudio(["microphone"], media);
  await send({ kind: "audio-record-start", id: "r1" });
  await send({ kind: "audio-record-stop", id: "r1" });
  const result = audio().find((m) => m.kind === "audio-record-result");
  assertEquals(
    result?.kind === "audio-record-result" &&
      [...new Uint8Array(result.audio)],
    [1, 2, 3],
  );
  assertEquals(media.live, 0);
});

Deno.test("AppBroker: a malformed start is ignored", async () => {
  const media = fakeAudioMedia();
  const { send, audio } = setupAudio(["microphone"], media);
  await send({ kind: "audio-record-start", id: "x".repeat(200) });
  await send({ kind: "audio-record-start", id: "r1", maxSeconds: -1 });
  await send({ kind: "audio-record-start", id: "r1", mimeType: 7 });
  assertEquals(media.opened, 0);
  assertEquals(audio(), []);
});

Deno.test("AppBroker: hiding the dashboard ends the recording; closing releases it", async () => {
  const media = fakeAudioMedia();
  const hidden = setupAudio(["microphone"], media);
  await hidden.send({ kind: "audio-record-start", id: "r1" });
  hidden.broker.setVisible(false);
  await drain();
  const result = hidden.audio().find((m) => m.kind === "audio-record-result");
  assertEquals(
    result?.kind === "audio-record-result" && result.ended,
    "hidden",
  );

  const other = fakeAudioMedia();
  const closed = setupAudio(["microphone"], other);
  await closed.send({ kind: "audio-record-start", id: "r1" });
  assertEquals(other.live, 1);
  closed.broker.close();
  assertEquals(other.live, 0);
});

Deno.test("AppBroker: a file read goes to serve as only the checked path and its options", async () => {
  const { sent, post } = setup({
    capabilities: ["files:read"],
    run: [],
    files: ["theme/**"],
  });
  await post({
    type: "file.read",
    id: "r",
    payload: { path: "theme/a.css", encoding: "bytes", sneaky: "x" },
  });
  assertEquals(sent.length, 1);
  assertEquals(sent[0].frame.type, "file.read");
  assertEquals(sent[0].frame.payload, {
    path: "theme/a.css",
    encoding: "bytes",
  });
});

Deno.test("AppBroker: a listing with no patterns asks serve for the app's own", async () => {
  const { sent, post } = setup({
    capabilities: ["files:read"],
    run: [],
    files: ["theme/**", "docs/*.md"],
  });
  await post({ type: "file.list", id: "l" });
  assertEquals(sent[0].frame.payload, {
    patterns: ["theme/**", "docs/*.md"],
  });
});

Deno.test("AppBroker: a refused file read never reaches serve", async () => {
  const { sent, post, framesFor } = setup({
    capabilities: ["files:read"],
    run: [],
    files: ["theme/**"],
  });
  await post({ type: "file.read", id: "n", payload: { path: ".env" } });
  assertEquals(sent.length, 0);
  assertEquals(framesFor("n")[0].error?.code, "app_capability_denied");
});

function setupClipboard(
  capabilities: readonly string[],
  overrides: Partial<HostClipboard> = {},
  offer = true,
) {
  const { app, host } = fakePair();
  const received: HostMessage[] = [];
  app.onmessage = (event) => received.push(event.data as HostMessage);
  const copied: string[] = [];
  const clipboard: HostClipboard = {
    personActed: () => true,
    write: (text) => {
      copied.push(text);
      return Promise.resolve(true);
    },
    ...overrides,
  };
  const broker = new AppBroker(host, {
    app: {
      name: "@acme/studio",
      title: "Studio",
      local: false,
      capabilities: [...capabilities],
      run: [],
      methods: [],
    },
    theme: { mode: "light", tokens: {} },
    connected: true,
    path: "/",
    ...(offer ? { clipboard } : {}),
    host: {
      sendFrame: () => {},
      isHttpRead: () => false,
      request: () => Promise.resolve({}),
      subscribeHealth: () => () => {},
      navigate: () => {},
      close: () => {},
    },
  });
  const copy = (id: string, text: string) => {
    app.postMessage({ kind: "clipboard-write", id, text });
    return drain();
  };
  const results = () =>
    received.flatMap((message) =>
      message.kind === "clipboard-write-result" ? [message] : []
    );
  return { broker, app, received, copied, copy, results };
}

Deno.test("AppBroker: init offers copying only when the dashboard has a clipboard", async () => {
  const offered = setupClipboard([]);
  const without = setupClipboard([], {}, false);
  await drain();
  const features = (received: HostMessage[]) =>
    received[0]?.kind === "init" ? received[0].features : undefined;
  assertEquals(features(offered.received), ["clipboard-write"]);
  assertEquals(features(without.received), []);
});

Deno.test("AppBroker: a dashboard without a clipboard ignores a copy", async () => {
  const { copy, results } = setupClipboard(["clipboard:write"], {}, false);
  await copy("c1", "x");
  assertEquals(results(), []);
});

Deno.test("AppBroker: a copy reads the person's action when it arrives, before writing", async () => {
  const order: string[] = [];
  const { copy, results } = setupClipboard(["clipboard:write"], {
    personActed: () => {
      order.push("checked");
      return true;
    },
    write: () => {
      order.push("wrote");
      return Promise.resolve(true);
    },
  });
  await copy("c1", "ref");
  assertEquals(order, ["checked", "wrote"]);
  assertEquals(results().map((r) => r.outcome), ["copied"]);
});

Deno.test("AppBroker: a refused copy never reaches the clipboard and says why", async () => {
  for (
    const [capabilities, acted, outcome] of [
      [[], true, "denied"],
      [["clipboard:write"], false, "no_action"],
    ] as const
  ) {
    let wrote = false;
    const { copy, results } = setupClipboard(capabilities, {
      personActed: () => acted,
      write: () => {
        wrote = true;
        return Promise.resolve(true);
      },
    });
    await copy("c1", "x");
    assertEquals(results().map((r) => r.outcome), [outcome]);
    assert(typeof results()[0].reason === "string");
    assertEquals(wrote, false);
  }
});

Deno.test("AppBroker: a browser that refuses or throws answers failed", async () => {
  for (
    const write of [
      () => Promise.resolve(false),
      () => Promise.reject(new Error("NotAllowedError")),
    ]
  ) {
    const { copy, results } = setupClipboard(["clipboard:write"], { write });
    await copy("c1", "x");
    assertEquals(results().map((r) => r.outcome), ["failed"]);
  }
});

Deno.test("AppBroker: a copy that settles after the broker closed posts nothing", async () => {
  let finish = (_copied: boolean) => {};
  const { broker, copy, results } = setupClipboard(["clipboard:write"], {
    write: () => new Promise((resolve) => (finish = resolve)),
  });
  await copy("c1", "x");
  broker.close();
  finish(true);
  await drain();
  assertEquals(results(), []);
});

function setupDownloads(
  capabilities: readonly string[],
  overrides: Partial<HostDownload> = {},
  offer = true,
) {
  const { app, host } = fakePair();
  const received: HostMessage[] = [];
  app.onmessage = (event) => received.push(event.data as HostMessage);
  const started: MockDownload[] = [];
  const downloads: HostDownload = {
    mayStart: () => true,
    start: (file, bytes) => {
      started.push({ ...file, bytes });
    },
    ...overrides,
  };
  new AppBroker(host, {
    app: {
      name: "@acme/studio",
      title: "Studio",
      local: false,
      capabilities: [...capabilities],
      run: [],
      methods: [],
    },
    theme: { mode: "light", tokens: {} },
    connected: true,
    path: "/",
    ...(offer ? { downloads } : {}),
    host: {
      sendFrame: () => {},
      isHttpRead: () => false,
      request: () => Promise.resolve({}),
      subscribeHealth: () => () => {},
      navigate: () => {},
      close: () => {},
    },
  });
  const save = async (name: string) => {
    app.postMessage({
      kind: "download",
      id: "d1",
      name,
      bytes: new ArrayBuffer(1),
    });
    await drain();
    return received.flatMap((message) =>
      message.kind === "download-result" ? [message.outcome] : []
    );
  };
  return { app, received, started, save };
}

Deno.test("AppBroker: a dashboard without downloads offers none and ignores a request", async () => {
  const { received, save } = setupDownloads(["downloads:write"], {}, false);
  assertEquals(await save("a.json"), []);
  assertEquals(
    received[0]?.kind === "init" ? received[0].features : undefined,
    [],
  );
});

Deno.test("AppBroker: a refused download never reaches the browser", async () => {
  const { started, save } = setupDownloads(["downloads:write"]);
  assertEquals(await save("a.html"), ["refused_name"]);
  assertEquals(started, []);
});

Deno.test("AppBroker: a browser that throws on a download answers failed", async () => {
  const { save } = setupDownloads(["downloads:write"], {
    start: () => {
      throw new Error("refused");
    },
  });
  assertEquals(await save("a.json"), ["failed"]);
});

Deno.test("AppBroker: a method run that sets definition tags is refused, not sent without them", async () => {
  const { sent, post, framesFor } = setup({
    capabilities: [],
    run: [],
    methods: [{ behavior: "plan", type: "@acme/plan", methods: ["setMeta"] }],
  });
  await post({
    type: "model.method.run",
    id: "a",
    payload: {
      modelIdOrName: "plan",
      methodName: "setMeta",
      definitionTags: { factory: "a" },
    },
  });
  assertEquals(sent, []);
  assertEquals(framesFor("a").map((frame) => frame.type), ["error"]);
});
