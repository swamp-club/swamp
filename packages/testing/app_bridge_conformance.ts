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
/** The bridge's shapes, restated so this package keeps no sibling imports. */
export interface AppBridgeGrant {
  readonly capabilities: readonly string[];
  readonly run: readonly string[];
  readonly methods?: readonly {
    readonly behavior?: string;
    readonly type: string;
    readonly methods: readonly string[];
  }[];
  readonly files?: readonly string[];
}

interface BridgeFrame {
  readonly type: string;
  readonly id: string;
  readonly payload?: unknown;
  readonly error?: { readonly code: string; readonly message: string };
}

interface HostMessage {
  readonly kind: string;
  readonly frame?: BridgeFrame;
  readonly features?: readonly string[];
  readonly id?: string;
  readonly status?: string;
  readonly audio?: ArrayBuffer;
  readonly ended?: string;
  readonly outcome?: string;
}

export interface AppBridgePort {
  postMessage(message: unknown): void;
  onmessage: ((event: { data: unknown }) => void) | null;
}

/** Starts a host with this grant; the reply is its app-side port. */
export interface AppBridgeConformanceHarness {
  readonly name: string;
  start(
    grant: AppBridgeGrant,
    replies: Readonly<Record<string, unknown>>,
  ): AppBridgePort;
  /** Starts a host that offers recording, whose microphone grants at once and returns bytes on stop. */
  startRecording?(grant: AppBridgeGrant): AppBridgePort;
  /** Starts a host whose socket to serve has not opened; `connect` opens it. */
  startDisconnected?(
    grant: AppBridgeGrant,
    replies: Readonly<Record<string, unknown>>,
  ): { readonly port: AppBridgePort; connect(): void };
  /** Starts a host that offers copying; `personAction` is whether a click or key press came just before each copy. */
  startClipboard?(
    grant: AppBridgeGrant,
    options: { readonly personAction: boolean },
  ): AppBridgeClipboardHost;
  /** Starts a host that offers downloads; `personAction` is whether a click or key press came just before each one. */
  startDownloads?(
    grant: AppBridgeGrant,
    options: { readonly personAction: boolean },
  ): AppBridgeDownloadHost;
}

export interface AppBridgeDownloadHost {
  readonly port: AppBridgePort;
  /** Each download the host started, oldest first. */
  downloads(): readonly {
    readonly name: string;
    readonly type: string;
    readonly bytes: ArrayBuffer;
  }[];
}

export interface AppBridgeClipboardHost {
  readonly port: AppBridgePort;
  /** Each text the host wrote to its clipboard, oldest first. */
  copied(): readonly string[];
}

interface Session {
  readonly port: AppBridgePort;
  readonly received: HostMessage[];
  send(frame: BridgeFrame): void;
  reply(id: string): Promise<BridgeFrame>;
}

function open(port: AppBridgePort): Session {
  const received: HostMessage[] = [];
  const waiting = new Map<string, (frame: BridgeFrame) => void>();
  port.onmessage = (event) => {
    const message = event.data as HostMessage;
    received.push(message);
    if (message.kind === "frame" && message.frame) {
      waiting.get(message.frame.id)?.(message.frame);
    }
  };
  return {
    port,
    received,
    send: (frame) => port.postMessage({ kind: "frame", frame }),
    reply: (id) => new Promise((resolve) => waiting.set(id, resolve)),
  };
}

/** Delivery is on microtasks, so this runs everything already sent. */
async function deliverSent(): Promise<void> {
  for (let i = 0; i < 20; i++) await Promise.resolve();
}

/** Rules every host holds to, so a mock host cannot drift from the broker. */
export function appBridgeConformanceSuite(
  harness: AppBridgeConformanceHarness,
): void {
  const test = (name: string, body: () => Promise<void>) =>
    Deno.test(`app bridge conformance (${harness.name}): ${name}`, body);

  test("starts with an init message", async () => {
    const session = open(harness.start({ capabilities: [], run: [] }, {}));
    await Promise.resolve();
    await new Promise((resolve) => queueMicrotask(() => resolve(null)));
    assertEquals(session.received[0]?.kind, "init");
  });

  if (harness.startDisconnected !== undefined) {
    const startDisconnected = harness.startDisconnected;
    test("answers a request sent before it connects once it connects", async () => {
      const host = startDisconnected(
        { capabilities: ["runs:read"], run: [] },
        { "workflow.run.search": { data: { total: 3 } } },
      );
      const session = open(host.port);
      let answered = false;
      const reply = session.reply("a").then((frame) => {
        answered = true;
        return frame;
      });
      session.send({ type: "workflow.run.search", id: "a" });
      await deliverSent();
      assertEquals(answered, false);
      host.connect();
      assertEquals((await reply).payload, { data: { total: 3 } });
      assertEquals(
        session.received.some((message) => message.kind === "connection"),
        true,
      );
    });
  }

  test("answers a request its capability allows", async () => {
    const session = open(
      harness.start(
        { capabilities: ["runs:read"], run: [] },
        { "workflow.run.search": { data: { total: 3 } } },
      ),
    );
    const reply = session.reply("a");
    session.send({ type: "workflow.run.search", id: "a" });
    assertEquals((await reply).payload, { data: { total: 3 } });
  });

  test("answers a hub's member list for federation:read", async () => {
    const session = open(
      harness.start(
        { capabilities: ["federation:read"], run: [] },
        { "federation.member.list": { data: { members: [] } } },
      ),
    );
    const reply = session.reply("f");
    session.send({ type: "federation.member.list", id: "f" });
    assertEquals((await reply).payload, { data: { members: [] } });
  });

  test("refuses a request no capability allows", async () => {
    const session = open(
      harness.start({ capabilities: ["runs:read"], run: [] }, {
        "data.query": { data: {} },
      }),
    );
    const reply = session.reply("b");
    session.send({
      type: "data.query",
      id: "b",
      payload: { predicate: "true" },
    });
    const frame = await reply;
    assertEquals(frame.type, "error");
    assertEquals(frame.error?.code, "app_capability_denied");
  });

  for (const type of ["vault.get", "access.grant.list", "app.approve"]) {
    test(`never lets ${type} through`, async () => {
      const session = open(
        harness.start(
          {
            capabilities: [
              "runs:read",
              "data:read",
              "catalog:read",
              "health:read",
              "workers:read",
              "federation:read",
            ],
            run: [],
          },
          { [type]: { data: {} } },
        ),
      );
      const reply = session.reply("c");
      session.send({ type, id: "c" });
      assertEquals((await reply).error?.code, "app_capability_denied");
    });
  }

  test("starts only the workflows it names", async () => {
    const session = open(
      harness.start({ capabilities: [], run: ["@acme/nightly"] }, {}),
    );
    const reply = session.reply("d");
    session.send({
      type: "workflow.run",
      id: "d",
      payload: { workflowIdOrName: "@acme/other" },
    });
    assertEquals((await reply).error?.code, "app_capability_denied");
  });

  test("ignores a malformed message", async () => {
    const session = open(harness.start({ capabilities: [], run: [] }, {}));
    session.port.postMessage({ kind: "frame", frame: { type: 3 } });
    session.port.postMessage("nonsense");
    const reply = session.reply("e");
    session.send({ type: "data.query", id: "e" });
    assert((await reply).error !== undefined);
  });

  test("runs a method only on a listed behavior", async () => {
    const session = open(harness.start({ capabilities: [], run: [] }, {}));
    const reply = session.reply("f");
    session.send({
      type: "model.method.run",
      id: "f",
      payload: { modelIdOrName: "anything", methodName: "x" },
    });
    assertEquals((await reply).error?.code, "app_capability_denied");
  });

  test("runs only the methods a listed behavior names", async () => {
    const session = open(
      harness.start({
        capabilities: [],
        run: [],
        methods: [{
          behavior: "board",
          type: "@acme/board",
          methods: ["tick"],
        }],
      }, {}),
    );
    const reply = session.reply("g");
    session.send({
      type: "model.method.run",
      id: "g",
      payload: { modelIdOrName: "board", methodName: "delete" },
    });
    assertEquals((await reply).error?.code, "app_capability_denied");
  });

  const typeWide: AppBridgeGrant = {
    capabilities: [],
    run: [],
    methods: [{ type: "@acme/agent", methods: ["run"] }],
  };

  test("runs a listed method on any behavior of a type-wide entry", async () => {
    const session = open(
      harness.start(typeWide, { "model.method.run": { data: {} } }),
    );
    const reply = session.reply("t1");
    session.send({
      type: "model.method.run",
      id: "t1",
      payload: { modelIdOrName: "any-agent", methodName: "run" },
    });
    assertEquals((await reply).error, undefined);
  });

  test("refuses a method a type-wide entry does not list", async () => {
    const session = open(harness.start(typeWide, {}));
    const reply = session.reply("t2");
    session.send({
      type: "model.method.run",
      id: "t2",
      payload: { modelIdOrName: "any-agent", methodName: "delete" },
    });
    assertEquals((await reply).error?.code, "app_capability_denied");
  });

  test("refuses a direct run of another type than a type-wide entry's", async () => {
    const session = open(harness.start(typeWide, {}));
    const reply = session.reply("t3");
    session.send({
      type: "model.method.run",
      id: "t3",
      payload: {
        modelIdOrName: "fresh",
        methodName: "run",
        typeArg: "command/shell",
        definitionName: "fresh",
      },
    });
    assertEquals((await reply).error?.code, "app_capability_denied");
  });

  test("reads a file its files: patterns match", async () => {
    const session = open(
      harness.start(
        { capabilities: ["files:read"], run: [], files: ["theme/**"] },
        { "file.read": { data: { path: "theme/a.css" } } },
      ),
    );
    const reply = session.reply("h");
    session.send({
      type: "file.read",
      id: "h",
      payload: { path: "theme/a.css" },
    });
    assertEquals((await reply).payload, { data: { path: "theme/a.css" } });
  });

  for (
    const [label, grant, path] of [
      ["a path no pattern matches", ["theme/**"], "README.md"],
      ["an excluded path, even under **", ["**"], ".git/config"],
      ["a path that leaves the repo", ["**"], "theme/../../etc/passwd"],
      ["any path without files:read", [], "theme/a.css"],
    ] as const
  ) {
    test(`refuses to read ${label}`, async () => {
      const session = open(
        harness.start(
          {
            capabilities: grant.length === 0 ? [] : ["files:read"],
            run: [],
            files: grant,
          },
          { "file.read": { data: {} } },
        ),
      );
      const reply = session.reply("i");
      session.send({ type: "file.read", id: "i", payload: { path } });
      assertEquals((await reply).error?.code, "app_capability_denied");
    });
  }

  test("lists only its own files: patterns", async () => {
    const session = open(
      harness.start(
        { capabilities: ["files:read"], run: [], files: ["theme/**"] },
        { "file.list": { data: { files: [], truncated: false } } },
      ),
    );
    const refused = session.reply("j");
    session.send({ type: "file.list", id: "j", payload: { patterns: ["**"] } });
    assertEquals((await refused).error?.code, "app_capability_denied");
    const listed = session.reply("k");
    session.send({ type: "file.list", id: "k" });
    assertEquals((await listed).payload, {
      data: { files: [], truncated: false },
    });
  });

  const startClipboard = harness.startClipboard;
  if (startClipboard !== undefined) {
    const settleCopy = async () => {
      for (let i = 0; i < 20; i++) await Promise.resolve();
    };
    const outcomes = (session: Session, id: string) =>
      session.received.flatMap((message) =>
        message.kind === "clipboard-write-result" && message.id === id
          ? [message.outcome]
          : []
      );
    const copy = (session: Session, id: string, text: string) =>
      session.port.postMessage({ kind: "clipboard-write", id, text });

    test("offers copying in its init message", async () => {
      const host = startClipboard({ capabilities: [], run: [] }, {
        personAction: true,
      });
      const session = open(host.port);
      await settleCopy();
      assert(session.received[0]?.features?.includes("clipboard-write"));
    });

    test("copies for an app with clipboard:write after a person's action", async () => {
      const host = startClipboard(
        { capabilities: ["clipboard:write"], run: [] },
        { personAction: true },
      );
      const session = open(host.port);
      copy(session, "c1", "stage:design");
      await settleCopy();
      assertEquals(outcomes(session, "c1"), ["copied"]);
      assertEquals(host.copied(), ["stage:design"]);
    });

    test("refuses to copy for an app without clipboard:write", async () => {
      const host = startClipboard({ capabilities: ["data:read"], run: [] }, {
        personAction: true,
      });
      const session = open(host.port);
      copy(session, "c1", "x");
      await settleCopy();
      assertEquals(outcomes(session, "c1"), ["denied"]);
      assertEquals(host.copied(), []);
    });

    test("refuses a copy no person's action came before", async () => {
      const host = startClipboard(
        { capabilities: ["clipboard:write"], run: [] },
        { personAction: false },
      );
      const session = open(host.port);
      copy(session, "c1", "x");
      await settleCopy();
      assertEquals(outcomes(session, "c1"), ["no_action"]);
      assertEquals(host.copied(), []);
    });

    test("refuses a copy over the size cap", async () => {
      const host = startClipboard(
        { capabilities: ["clipboard:write"], run: [] },
        { personAction: true },
      );
      const session = open(host.port);
      copy(session, "c1", "x".repeat(1024 * 1024 + 1));
      await settleCopy();
      assertEquals(outcomes(session, "c1"), ["too_large"]);
      assertEquals(host.copied(), []);
    });
  }

  const startDownloads = harness.startDownloads;
  if (startDownloads !== undefined) {
    const granted = { capabilities: ["downloads:write"], run: [] };
    const download = async (
      grant: AppBridgeGrant,
      personAction: boolean,
      name: string,
      size: number,
    ) => {
      const host = startDownloads(grant, { personAction });
      const session = open(host.port);
      const bytes = new Uint8Array(size).fill(7).buffer;
      session.port.postMessage({ kind: "download", id: "d1", name, bytes });
      await deliverSent();
      return {
        features: session.received[0]?.features,
        outcomes: session.received.flatMap((message) =>
          message.kind === "download-result" && message.id === "d1"
            ? [message.outcome]
            : []
        ),
        started: host.downloads(),
      };
    };

    test("starts a download under the safe name for an app with downloads:write", async () => {
      const result = await download(granted, true, "../out/a.JSON", 3);
      assert(result.features?.includes("download"));
      assertEquals(result.outcomes, ["started"]);
      assertEquals(result.started.length, 1);
      const { name, type, bytes } = result.started[0];
      assertEquals([name, type], ["a.json", "application/json"]);
      assertEquals([...new Uint8Array(bytes)], [7, 7, 7]);
    });

    test("refuses a download and starts nothing", async () => {
      const none = { capabilities: ["data:read"], run: [] };
      for (
        const [grant, acted, name, size, outcome] of [
          [none, true, "a.json", 1, "denied"],
          [granted, false, "a.json", 1, "no_action"],
          [granted, true, "a.html", 1, "refused_name"],
          [granted, true, "a.json", 32 * 1024 * 1024 + 1, "too_large"],
        ] as const
      ) {
        const result = await download(grant, acted, name, size);
        assertEquals(result.outcomes, [outcome]);
        assertEquals(result.started, []);
      }
    });
  }

  const startRecording = harness.startRecording;
  if (startRecording === undefined) return;

  const settle = async () => {
    for (let i = 0; i < 20; i++) await Promise.resolve();
  };
  const audioFor = (session: Session, id: string) =>
    session.received.filter((message) =>
      message.kind.startsWith("audio-record-") && message.id === id
    );

  test("offers recording in its init message", async () => {
    const session = open(startRecording({ capabilities: [], run: [] }));
    await settle();
    assert(session.received[0]?.features?.includes("audio-record"));
  });

  test("refuses to record for an app without microphone", async () => {
    const session = open(
      startRecording({ capabilities: ["data:read"], run: [] }),
    );
    session.port.postMessage({ kind: "audio-record-start", id: "r1" });
    await settle();
    assertEquals(
      audioFor(session, "r1").map((message) => message.status),
      ["denied"],
    );
  });

  test("records for an app with microphone and returns the bytes on stop", async () => {
    const session = open(
      startRecording({ capabilities: ["microphone"], run: [] }),
    );
    session.port.postMessage({ kind: "audio-record-start", id: "r1" });
    await settle();
    assertEquals(
      audioFor(session, "r1").map((message) => message.status),
      ["requesting", "recording"],
    );
    session.port.postMessage({ kind: "audio-record-stop", id: "r1" });
    await settle();
    const result = audioFor(session, "r1").find((message) =>
      message.kind === "audio-record-result"
    );
    assert(result?.audio !== undefined && result.audio.byteLength > 0);
    assertEquals(result.ended, "stopped");
  });

  test("records one at a time, until the stopped recording is delivered", async () => {
    const session = open(
      startRecording({ capabilities: ["microphone"], run: [] }),
    );
    session.port.postMessage({ kind: "audio-record-start", id: "r1" });
    await settle();
    session.port.postMessage({ kind: "audio-record-stop", id: "r1" });
    session.port.postMessage({ kind: "audio-record-start", id: "r2" });
    await settle();
    assertEquals(
      audioFor(session, "r2").map((message) => message.status),
      ["error"],
    );
    session.port.postMessage({ kind: "audio-record-start", id: "r3" });
    await settle();
    assertEquals(
      audioFor(session, "r3").map((message) => message.status),
      ["requesting", "recording"],
    );
  });
}
