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

import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
  assertThrows,
} from "@std/assert";
import { dirname, join } from "@std/path";
import { waitFor } from "@swamp-club/swamp-testing";
import { captureLogs } from "./remote_secrets_baseline_harness.ts";
import type { AuthLoginEvent } from "../src/libswamp/auth/login.ts";
import { createLibSwampContext } from "../src/libswamp/context.ts";
import type {
  SignedInState,
  StartDeps,
  StartHarnessInfo,
  StartSignals,
  StartStatus,
  StartWorkspaceSummary,
} from "../src/libswamp/start/start.ts";
import type { HarnessLaunchSpec } from "../src/domain/start/harness.ts";
import { IN_PAGE_LAUNCH_LINE } from "../src/domain/start/harness.ts";
import {
  type BrowserSignInDeps,
  createBrowserSignInDeps,
} from "../src/libswamp/start/browser_sign_in.ts";
import { DeviceAuthPendingError } from "../src/libswamp/auth/login.ts";
import type { LaunchOutcome } from "../src/domain/start/terminal_launcher.ts";
import { CodexSessionFinder } from "../src/infrastructure/process/agent_sessions/codex_session_finder.ts";
import type { WorkspaceHub } from "../src/serve/local/workspace_hub.ts";
import { TrustedHosts } from "../src/serve/local/trusted_hosts.ts";
import {
  EmbeddedTerminals,
  type EmbeddedTerminalSession,
  type EmbeddedTerminalViewer,
} from "../src/infrastructure/process/terminal/embedded_terminal.ts";
import { ListenHost } from "../src/serve/local/listen_host.ts";
import { UserError } from "../src/domain/errors.ts";
import { StartSessionFileRepository } from "../src/infrastructure/persistence/start_session_file_repository.ts";
import { WorkspaceRegistryFileRepository } from "../src/infrastructure/persistence/workspace_registry_file_repository.ts";
import { assertPathEquals } from "../src/infrastructure/persistence/path_test_helpers.ts";
import {
  probeStartServer,
  START_PING_TOKEN_HEADER,
} from "../src/infrastructure/process/start_instance_probe.ts";
import {
  createCrossWorkspaceSearchDeps,
  type CrossWorkspaceSearchDeps,
} from "../src/libswamp/workspace/cross_workspace_search.ts";
import type { WorkspaceBehaviorSource } from "../src/domain/models/workspace_behavior_source.ts";
import type { StartBehaviorSearchReply } from "../src/serve/start/start_behavior_search.ts";
import {
  type StartServerEnd,
  type StartServerHandle,
  type StartServerOptions,
  type StartServerTimeouts,
  startStartServer,
  type StartWorkspaceClaims,
} from "../src/serve/start/start_server.ts";

const TOKEN = "test-token-" + crypto.randomUUID();
const LONG: StartServerTimeouts = {
  afterLaunchIdleMs: 60_000,
  beforeLaunchIdleMs: 60_000,
  copyFallbackMs: 60_000,
};

interface Fakes {
  deps: StartDeps;
  opened: HarnessLaunchSpec[];
  releaseOpen: () => void;
  openGate: Promise<void> | null;
  signInEvents: AuthLoginEvent[];
  signInGate: Promise<void> | null;
  launchOpened: boolean;
  signedIn: SignedInState;
  signedInChecks: number;
  signedInGate: Promise<void> | null;
  picked: string | null;
  pickGate: Promise<void> | null;
  picks: number;
  prompts: string[];
  briefs: Array<{ briefFile: string; content: string }>;
  signals: StartSignals;
  onPath: Record<string, string>;
  failure: Pick<LaunchOutcome, "tried" | "reason">;
}

function makeFakes(dataDir: string): Fakes {
  const f: Fakes = {
    deps: undefined as unknown as StartDeps,
    opened: [],
    releaseOpen: () => {},
    openGate: null,
    signInEvents: [],
    signInGate: null,
    launchOpened: true,
    signedIn: { kind: "signed_in", username: "ada", source: "file" },
    signedInChecks: 0,
    signedInGate: null,
    picked: null,
    pickGate: null,
    picks: 0,
    prompts: [],
    briefs: [],
    signals: {
      kubeconfig: false,
      awsConfig: false,
      gcloudAdc: false,
      claudeTranscripts: false,
      codexSessions: false,
    },
    onPath: { claude: "/usr/local/bin/claude" },
    failure: {},
  };
  const tools = new Map<string, string[]>();
  f.deps = {
    dataDir,
    configDir: join(dataDir, "config"),
    os: "darwin",
    checkSignedIn: async () => {
      f.signedInChecks++;
      if (f.signedInGate) await f.signedInGate;
      return f.signedIn;
    },
    apiKeyFromEnv: () => false,
    repo: {
      isRepo: async (path) => {
        try {
          await Deno.stat(join(path, ".swamp.yaml"));
          return true;
        } catch {
          return false;
        }
      },
      init: (path) => Deno.writeTextFile(join(path, ".swamp.yaml"), "x: 1\n"),
      enrolledTools: (path) => Promise.resolve(tools.get(path) ?? []),
      setTools: (path, list) => {
        tools.set(path, [...list]);
        return Promise.resolve();
      },
    },
    sessions: new StartSessionFileRepository(),
    lookup: (name) => Promise.resolve(f.onPath[name] ? [f.onPath[name]] : []),
    terminalLauncher: {
      open: async (spec) => {
        f.opened.push(spec);
        if (f.openGate) await f.openGate;
        return {
          method: f.launchOpened ? "macos_terminal" : "copy_command",
          opened: f.launchOpened,
          command: "cd '/w' && 'claude'",
          ...(f.launchOpened ? {} : f.failure),
        };
      },
    },
    writeBrief: (_ws, briefFile, content) => {
      f.briefs.push({ briefFile, content });
      return Promise.resolve();
    },
    signals: () => Promise.resolve(f.signals),
    signIn: async function* () {
      let first = true;
      for (const event of f.signInEvents) {
        yield event;
        if (first && f.signInGate) await f.signInGate;
        first = false;
      }
    },
    now: () => new Date("2026-10-03T10:00:00.000Z"),
    randomUUID: () => crypto.randomUUID(),
    random: () => 0,
    isRunning: () => Promise.resolve(false),
    registry: new WorkspaceRegistryFileRepository(join(dataDir, ".config")),
    agentSessions: new CodexSessionFinder({
      sessionsRoot: join(dataDir, "codex-sessions"),
      now: () => new Date("2026-10-03T12:00:00.000Z"),
    }),
    folderPicker: {
      available: () => Promise.resolve(true),
      pick: async (prompt) => {
        f.picks++;
        f.prompts.push(prompt);
        if (f.pickGate) await f.pickGate;
        return f.picked;
      },
    },
  };
  return f;
}

interface Claims {
  readonly claims: StartWorkspaceClaims;
  readonly claimed: string[];
  readonly released: string[];
  failRelease: boolean;
}

function makeClaims(): Claims {
  const c: Claims = {
    claimed: [],
    released: [],
    failRelease: false,
    claims: {
      claim: (_name, path, open) => {
        c.claimed.push(path);
        return open();
      },
      release: (path) => {
        c.released.push(path);
        return c.failRelease
          ? Promise.reject(new Error("release failed"))
          : Promise.resolve();
      },
    },
  };
  return c;
}

interface Env {
  handle: StartServerHandle;
  fakes: Fakes;
  claims: Claims;
  dataDir: string;
  dist: string;
  opened: Array<{ path: string; created: boolean }>;
  shutdown: () => Promise<void>;
}

const workspaceDir = (dataDir: string, name: string) =>
  join(dataDir, "workspaces", name);

async function withStartServer(
  fn: (env: Env) => Promise<void>,
  timeouts: StartServerTimeouts = LONG,
  hub?: WorkspaceHub,
  startPage?: boolean,
  serving: Pick<
    StartServerOptions,
    | "port"
    | "listenHost"
    | "trustedHosts"
    | "idleStop"
    | "behaviorSearch"
    | "newFlow"
    | "embeddedTerminals"
    | "browserSignIn"
    | "windowLauncher"
    | "proxyHosts"
    | "signInTimings"
  > = {},
): Promise<void> {
  const dir = await Deno.makeTempDir({ prefix: "swamp-start-server-" });
  try {
    const dist = join(dir, "dist");
    const dataDir = join(dir, "data");
    await Deno.mkdir(join(dist, "assets"), { recursive: true });
    await Deno.mkdir(dataDir);
    await Deno.writeTextFile(join(dist, "index.html"), "<html>start</html>");
    await Deno.writeTextFile(join(dist, "assets", "app.js"), "export {};");
    const fakes = makeFakes(dataDir);
    const claims = makeClaims();
    const opened: Array<{ path: string; created: boolean }> = [];
    const handle = startStartServer({
      ctx: createLibSwampContext(),
      deps: fakes.deps,
      token: TOKEN,
      distDir: dist,
      claims: claims.claims,
      onWorkspaceOpened: (path, created) => opened.push({ path, created }),
      timeouts,
      hub,
      startPage,
      ...serving,
    });
    let stopped = false;
    const shutdown = async () => {
      if (stopped) return;
      stopped = true;
      await handle.shutdown();
    };
    try {
      await fn({ handle, fakes, claims, dataDir, dist, opened, shutdown });
    } finally {
      fakes.releaseOpen();
      await shutdown();
    }
  } finally {
    if (Deno.build.os === "windows") {
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(dir, { recursive: true });
    }
  }
}

async function withStartServerBeside(
  heldHost: string,
  serving: Pick<StartServerOptions, "listenHost">,
  fn: (env: Env) => Promise<void>,
  startPage?: boolean,
): Promise<void> {
  const attempts = 5;
  for (let attempt = 1;; attempt++) {
    // Holding the unserved address on the server's port keeps parallel tests
    // off it, and a server that binds it or 0.0.0.0 cannot start.
    using held = Deno.listen({ hostname: heldHost, port: 0 });
    const port = (held.addr as Deno.NetAddr).port;
    let started = false;
    try {
      await withStartServer(
        async (env) => {
          started = true;
          assertEquals(env.handle.port, port);
          await fn(env);
        },
        LONG,
        undefined,
        startPage,
        { ...serving, port },
      );
      return;
    } catch (error) {
      const lostRace = !started && error instanceof UserError &&
        error.message.includes(`Port ${port} `);
      if (!lostRace || attempt === attempts) throw error;
    }
  }
}

async function rawStatus(
  port: number,
  headers: string[],
  hostname = "127.0.0.1",
): Promise<number> {
  const conn = await Deno.connect({ hostname, port });
  try {
    const hasConnection = headers.some((h) => /^connection:/i.test(h));
    const request = [
      ...headers,
      ...(hasConnection ? [] : ["Connection: close"]),
      "",
      "",
    ].join("\r\n");
    await conn.write(new TextEncoder().encode(request));
    const buf = new Uint8Array(4096);
    let text = "";
    while (!text.includes("\r\n")) {
      const n = await conn.read(buf);
      if (n === null) break;
      text += new TextDecoder().decode(buf.subarray(0, n));
    }
    const match = /^HTTP\/1\.1 (\d{3})/.exec(text);
    assert(match, `no status line in ${JSON.stringify(text)}`);
    return Number(match[1]);
  } finally {
    conn.close();
  }
}

function upgradeHeaders(
  port: number,
  options: {
    origin?: string;
    protocol?: string;
    host?: string;
    path?: string;
    cookie?: string;
  },
): string[] {
  return [
    `GET ${options.path ?? "/start/ws"} HTTP/1.1`,
    `Host: ${options.host ?? `127.0.0.1:${port}`}`,
    "Upgrade: websocket",
    "Connection: Upgrade",
    "Sec-WebSocket-Version: 13",
    "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
    ...(options.origin ? [`Origin: ${options.origin}`] : []),
    ...(options.protocol
      ? [`Sec-WebSocket-Protocol: ${options.protocol}`]
      : []),
    ...(options.cookie ? [`Cookie: ${options.cookie}`] : []),
  ];
}

/** one HTTP request with any Host and Origin, which fetch will not send */
async function rawRequest(
  port: number,
  request: {
    method: string;
    path: string;
    host: string;
    origin?: string;
    token?: string;
    body?: unknown;
  },
): Promise<
  { status: number; headers: Map<string, string>; body: unknown }
> {
  const conn = await Deno.connect({ hostname: "127.0.0.1", port });
  try {
    const body = request.body === undefined ? "" : JSON.stringify(request.body);
    const lines = [
      `${request.method} ${request.path} HTTP/1.1`,
      `Host: ${request.host}`,
      ...(request.origin ? [`Origin: ${request.origin}`] : []),
      ...(request.token ? [`x-swamp-start-token: ${request.token}`] : []),
      "Content-Type: application/json",
      `Content-Length: ${new TextEncoder().encode(body).length}`,
      "Connection: close",
      "",
      body,
    ];
    await conn.write(new TextEncoder().encode(lines.join("\r\n")));
    const chunks: Uint8Array[] = [];
    const buf = new Uint8Array(4096);
    for (;;) {
      const n = await conn.read(buf);
      if (n === null) break;
      chunks.push(buf.slice(0, n));
    }
    const text = new TextDecoder().decode(
      chunks.reduce((all, c) => {
        const out = new Uint8Array(all.length + c.length);
        out.set(all);
        out.set(c, all.length);
        return out;
      }, new Uint8Array()),
    );
    const [head, ...rest] = text.split("\r\n\r\n");
    const [statusLine, ...headerLines] = head.split("\r\n");
    const headers = new Map<string, string>();
    for (const line of headerLines) {
      const at = line.indexOf(":");
      headers.set(line.slice(0, at).toLowerCase(), line.slice(at + 1).trim());
    }
    const raw = rest.join("\r\n\r\n");
    let parsed: unknown = raw;
    try {
      parsed = JSON.parse(raw);
    } catch {
      // not JSON
    }
    return {
      status: Number(/^HTTP\/1\.1 (\d{3})/.exec(statusLine)![1]),
      headers,
      body: parsed,
    };
  } finally {
    conn.close();
  }
}

/**
 * opens a WebSocket by hand and resolves with the close code the server
 * sends, or null if the connection simply ends
 */
async function heldUpgrade(
  port: number,
  headers: string[],
): Promise<{ status: number; closed: Promise<number | null> }> {
  const conn = await Deno.connect({ hostname: "127.0.0.1", port });
  await conn.write(new TextEncoder().encode([...headers, "", ""].join("\r\n")));
  const buf = new Uint8Array(4096);
  let head = "";
  let rest = new Uint8Array();
  while (!head.includes("\r\n\r\n")) {
    const n = await conn.read(buf);
    if (n === null) break;
    head += new TextDecoder().decode(buf.subarray(0, n));
    const end = head.indexOf("\r\n\r\n");
    if (end !== -1) {
      rest = buf.slice(
        new TextEncoder().encode(head.slice(0, end + 4)).length,
        n,
      );
    }
  }
  const status = Number(/^HTTP\/1\.1 (\d{3})/.exec(head)![1]);
  // a server close frame is 0x88, a length, then the two-byte code
  const codeOf = (frame: Uint8Array) =>
    frame.length >= 4 ? (frame[2] << 8) | frame[3] : null;
  const closed = (async () => {
    try {
      if (rest.length > 0 && rest[0] === 0x88) return codeOf(rest);
      for (;;) {
        const n = await conn.read(buf);
        if (n === null) return null;
        if (buf[0] === 0x88) return codeOf(buf.subarray(0, n));
      }
    } finally {
      conn.close();
    }
  })();
  return { status, closed };
}

const ADA = { id: "user-1", username: "ada" };

function fakeBrowserSignIn(
  signedInAs: { id: string; username: string } = ADA,
): BrowserSignInDeps & { ended: string[] } {
  const ended: string[] = [];
  return {
    ended,
    startDeviceAuth: () =>
      Promise.resolve({
        deviceCode: "dev",
        userCode: "ABCD-EFGH",
        verificationUri: "https://swamp-club.example/device",
        expiresIn: 600,
        interval: 0.001,
      }),
    pollDeviceToken: () => Promise.resolve({ accessToken: "browser-session" }),
    sessionAccount: () => Promise.resolve(signedInAs),
    endSession: (token) => {
      ended.push(token);
      return Promise.resolve();
    },
    machineAccount: () => Promise.resolve(ADA),
    now: () => Date.now(),
  };
}

type Payload = Partial<StartStatus> & {
  readonly harnesses?: readonly StartHarnessInfo[];
  readonly workspaces?: readonly StartWorkspaceSummary[];
  readonly suggestedName?: string;
  readonly defaultLocation?: string;
  readonly classic?: boolean;
  readonly field?: string;
  readonly message?: string;
  readonly path?: string | null;
  readonly ok?: boolean;
  readonly code?: string;
  readonly registeredAs?: string;
};

interface Frame {
  readonly type: string;
  readonly id?: string;
  readonly payload?: Payload;
  readonly event?: { readonly kind: string } & Record<string, unknown>;
  readonly error?: { readonly code: string; readonly message: string };
}

class Client {
  readonly frames: Frame[] = [];
  private waiters: Array<() => void> = [];
  private constructor(readonly ws: WebSocket) {
    ws.onmessage = (m) => {
      this.frames.push(JSON.parse(String(m.data)));
      for (const w of this.waiters.splice(0)) w();
    };
  }

  static async open(port: number, token = TOKEN): Promise<Client> {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/start/ws`, [
      "bearer." + token,
    ]);
    await new Promise<void>((resolve, reject) => {
      ws.onopen = () => resolve();
      ws.onerror = (e) => reject(new Error(`socket error: ${e}`));
    });
    return new Client(ws);
  }

  private next(): Promise<void> {
    return new Promise((resolve) => this.waiters.push(resolve));
  }

  async frame(pred: (f: Frame) => boolean): Promise<Frame> {
    while (true) {
      const found = this.frames.find(pred);
      if (found) return found;
      await this.next();
    }
  }

  send(type: string, payload?: unknown): string {
    const id = crypto.randomUUID();
    this.ws.send(JSON.stringify({ type, id, ...(payload ? { payload } : {}) }));
    return id;
  }

  async request(type: string, payload?: unknown): Promise<Payload> {
    const id = this.send(type, payload);
    const frame = await this.frame((f) =>
      f.id === id && (f.type === "error" || "payload" in f)
    );
    if (frame.type === "error") {
      throw new Error(`${type} failed: ${JSON.stringify(frame.error)}`);
    }
    assert(frame.payload, `${type} answered without a payload`);
    return frame.payload;
  }

  async requestError(
    type: string,
    payload?: unknown,
  ): Promise<{ readonly code: string; readonly message: string }> {
    const id = this.send(type, payload);
    const frame = await this.frame((f) =>
      f.id === id && (f.type === "error" || "payload" in f)
    );
    assertEquals(frame.type, "error", `${type} unexpectedly succeeded`);
    assert(frame.error);
    return frame.error;
  }

  /**
   * resolves once the server has dispatched every earlier request; an
   * unrecognised request is answered at once, in order, while one like
   * start.status queues behind a held launch
   */
  async dispatched(): Promise<void> {
    assertEquals(
      (await this.requestError("start.dispatched")).code,
      "invalid_request",
    );
  }

  async close(): Promise<void> {
    if (this.ws.readyState === WebSocket.CLOSED) return;
    const closed = new Promise<void>((resolve) => {
      this.ws.onclose = () => resolve();
    });
    this.ws.close();
    await closed;
  }
}

async function walkToTrust(client: Client): Promise<void> {
  await client.request("start.workspace.choose", { name: "first-workspace" });
  await client.request("start.task.save", { text: "list my pods" });
  await client.request("start.harness.choose", { id: "claude" });
}

Deno.test("startStartServer: answers a foreign Host with 421", async () => {
  await withStartServer(async ({ handle }) => {
    assertEquals(
      await rawStatus(handle.port, [
        "GET /dashboard/start HTTP/1.1",
        "Host: evil.example:80",
      ]),
      421,
    );
    assertEquals(
      await rawStatus(handle.port, [
        "GET /dashboard/start HTTP/1.1",
        `Host: 127.0.0.1:${handle.port + 1}`,
      ]),
      421,
    );
    assertEquals(
      await rawStatus(handle.port, [
        "GET /dashboard/start HTTP/1.1",
        `Host: localhost:${handle.port}`,
      ]),
      200,
    );
    assertEquals(
      await rawStatus(
        handle.port,
        upgradeHeaders(handle.port, {
          host: "evil.example",
          protocol: "bearer." + TOKEN,
        }),
      ),
      421,
    );
  });
});

Deno.test("startStartServer: refuses an upgrade from a foreign Origin with 403", async () => {
  await withStartServer(async ({ handle }) => {
    assertEquals(
      await rawStatus(
        handle.port,
        upgradeHeaders(handle.port, {
          origin: "https://evil.example",
          protocol: "bearer." + TOKEN,
        }),
      ),
      403,
    );
  });
});

Deno.test("startStartServer: refuses an upgrade with a missing or wrong token", async () => {
  await withStartServer(async ({ handle }) => {
    const origin = `http://127.0.0.1:${handle.port}`;
    assertEquals(
      await rawStatus(handle.port, upgradeHeaders(handle.port, { origin })),
      401,
    );
    assertEquals(
      await rawStatus(
        handle.port,
        upgradeHeaders(handle.port, { origin, protocol: "bearer.wrong" }),
      ),
      401,
    );
    assertEquals(
      await rawStatus(
        handle.port,
        upgradeHeaders(handle.port, { origin, protocol: TOKEN }),
      ),
      401,
    );
    assertEquals(
      await rawStatus(
        handle.port,
        upgradeHeaders(handle.port, { origin, protocol: "bearer." + TOKEN }),
      ),
      101,
    );
  });
});

Deno.test("startStartServer: echoes the bearer subprotocol for the right token", async () => {
  await withStartServer(async ({ handle }) => {
    const client = await Client.open(handle.port);
    try {
      assertEquals(client.ws.protocol, "bearer." + TOKEN);
    } finally {
      await client.close();
    }
  });
});

Deno.test("startStartServer: the new flow shows home for a workspace that has built something but has no task", async () => {
  for (
    const [serving, screen] of [[{}, "task"], [
      { newFlow: true },
      "home",
    ]] as const
  ) {
    await withStartServer(
      async ({ handle, dataDir }) => {
        const client = await Client.open(handle.port);
        try {
          await client.request("start.workspace.choose", {
            name: "built-here",
          });
          const dir = join(
            workspaceDir(dataDir, "built-here"),
            "models",
            "command",
            "shell",
          );
          await Deno.mkdir(dir, { recursive: true });
          await Deno.writeTextFile(
            join(dir, "probe.yaml"),
            [
              "type: command/shell",
              "typeVersion: 2026.02.09.1",
              `id: ${crypto.randomUUID()}`,
              "name: probe",
              "version: 1",
              "tags: {}",
              "globalArguments: {}",
              "methods: {}",
              "",
            ].join("\n"),
          );
          const shown = await client.request("start.tasks.show");
          assertEquals(shown.contents?.models, 1);
          assertEquals(shown.screen, screen);
        } finally {
          await client.close();
        }
      },
      LONG,
      undefined,
      undefined,
      serving,
    );
  }
});

Deno.test("startStartServer: /start/pty answers 404 when no terminal is offered in the page", async () => {
  await withStartServer(async ({ handle }) => {
    assertEquals(
      await rawStatus(
        handle.port,
        upgradeHeaders(handle.port, {
          path: "/start/pty",
          origin: `http://127.0.0.1:${handle.port}`,
          protocol: "bearer." + TOKEN,
        }),
      ),
      404,
    );
  });
});

Deno.test("startStartServer: /start/pty refuses a wrong token and a foreign Origin", async () => {
  const embeddedTerminals = new EmbeddedTerminals();
  await withStartServer(
    async ({ handle }) => {
      const pty = (origin: string, token: string) =>
        rawStatus(
          handle.port,
          upgradeHeaders(handle.port, {
            path: "/start/pty",
            origin,
            protocol: "bearer." + token,
          }),
        );
      assertEquals(await pty(`http://127.0.0.1:${handle.port}`, "wrong"), 401);
      assertEquals(await pty("https://evil.example", TOKEN), 403);
    },
    LONG,
    undefined,
    undefined,
    { embeddedTerminals },
  );
});

Deno.test("startStartServer: /start/pty refuses a page reached through a trusted proxy name when no sign-in is offered", async () => {
  const embeddedTerminals = new EmbeddedTerminals();
  await withStartServer(
    async ({ handle }) => {
      const through = (path: string) =>
        rawStatus(
          handle.port,
          upgradeHeaders(handle.port, {
            path,
            host: "proxy.example",
            origin: "https://proxy.example",
            protocol: "bearer." + TOKEN,
          }),
        );
      assertEquals(await through("/start/ws"), 101);
      assertEquals(await through("/start/pty"), 404);
    },
    LONG,
    undefined,
    undefined,
    {
      embeddedTerminals,
      trustedHosts: TrustedHosts.parse("proxy.example"),
    },
  );
});

Deno.test("startStartServer: /start/pty marks where the kept output ends and live output begins", async () => {
  let viewer: EmbeddedTerminalViewer | undefined;
  const encoder = new TextEncoder();
  const session = {
    attach(attached: EmbeddedTerminalViewer) {
      viewer = attached;
      attached.size({ cols: 120, rows: 40 });
      attached.data(encoder.encode("kept one"));
      attached.data(encoder.encode("kept two"));
      return () => {};
    },
  } as unknown as EmbeddedTerminalSession;
  class OneSession extends EmbeddedTerminals {
    override get(): EmbeddedTerminalSession {
      return session;
    }
  }
  await withStartServer(
    async ({ handle }) => {
      const ws = new WebSocket(`ws://127.0.0.1:${handle.port}/start/pty`, [
        "bearer." + TOKEN,
      ]);
      ws.binaryType = "arraybuffer";
      const frames: string[] = [];
      ws.onmessage = (event) =>
        frames.push(
          event.data instanceof ArrayBuffer
            ? new TextDecoder().decode(event.data)
            : String(event.data),
        );
      const closed = new Promise((resolve) => ws.onclose = resolve);
      try {
        await waitFor(() => frames.length === 4, "the kept output and its end");
        viewer?.size({ cols: 90, rows: 30 });
        viewer?.data(encoder.encode("live"));
        await waitFor(() => frames.length === 6, "the live output");
        assertEquals(frames, [
          '{"type":"size","cols":120,"rows":40}',
          "kept one",
          "kept two",
          '{"type":"replayed"}',
          '{"type":"size","cols":90,"rows":30}',
          "live",
        ]);
      } finally {
        ws.close();
        await closed;
      }
    },
    LONG,
    undefined,
    undefined,
    { embeddedTerminals: new OneSession() },
  );
});

const PROXY = "studio.example.ts.net";

function proxiedServing(
  signIn?: BrowserSignInDeps,
): Pick<
  StartServerOptions,
  "embeddedTerminals" | "trustedHosts" | "browserSignIn" | "newFlow"
> {
  return {
    newFlow: true,
    embeddedTerminals: new EmbeddedTerminals(),
    trustedHosts: TrustedHosts.parse(PROXY),
    ...(signIn ? { browserSignIn: signIn } : {}),
  };
}

async function signInThroughProxy(
  port: number,
): Promise<{ cookie: string | null; result: unknown }> {
  const begun = await rawRequest(port, {
    method: "POST",
    path: "/start/auth/begin",
    host: PROXY,
    origin: `https://${PROXY}`,
    token: TOKEN,
  });
  assertEquals(begun.status, 200);
  const { pendingId, userCode } = begun.body as {
    pendingId: string;
    userCode: string;
  };
  assertEquals(userCode, "ABCD-EFGH");
  let polled = { headers: new Map<string, string>(), body: {} as unknown };
  await waitFor(async () => {
    polled = await rawRequest(port, {
      method: "POST",
      path: "/start/auth/poll",
      host: PROXY,
      origin: `https://${PROXY}`,
      token: TOKEN,
      body: { pendingId },
    });
    return (polled.body as { kind: string }).kind !== "pending";
  }, "the sign-in to finish");
  const setCookie = polled.headers.get("set-cookie") ?? null;
  return {
    cookie: setCookie === null ? null : setCookie.split(";")[0],
    result: polled.body,
  };
}

Deno.test("startStartServer: a page over HTTPS from elsewhere must sign in before its socket or terminal open", async () => {
  await withStartServer(
    async ({ handle }) => {
      const status = await rawRequest(handle.port, {
        method: "POST",
        path: "/start/auth/status",
        host: PROXY,
        origin: `https://${PROXY}`,
        token: TOKEN,
      });
      assertEquals(status.body, { required: true, signedIn: false });
      const through = (path: string, cookie?: string) =>
        rawStatus(
          handle.port,
          upgradeHeaders(handle.port, {
            path,
            host: PROXY,
            origin: `https://${PROXY}`,
            protocol: "bearer." + TOKEN,
            ...(cookie ? { cookie } : {}),
          }),
        );
      assertEquals(await through("/start/ws"), 401);
      assertEquals(await through("/start/pty"), 401);
      assertEquals(
        await through(
          "/start/ws",
          `swamp-start-session-${handle.port}=made-up`,
        ),
        401,
      );
    },
    LONG,
    undefined,
    undefined,
    proxiedServing(fakeBrowserSignIn()),
  );
});

Deno.test("startStartServer: signing in as this machine's account opens the socket and the terminal, and the browser's swamp-club session is signed out", async () => {
  const signIn = fakeBrowserSignIn();
  await withStartServer(
    async ({ handle }) => {
      const { cookie, result } = await signInThroughProxy(handle.port);
      assertEquals(result, { kind: "signed_in", username: "ada" });
      assert(cookie !== null, "a session cookie is set");
      assertEquals(signIn.ended, ["browser-session"]);
      const through = (path: string) =>
        rawStatus(
          handle.port,
          upgradeHeaders(handle.port, {
            path,
            host: PROXY,
            origin: `https://${PROXY}`,
            protocol: "bearer." + TOKEN,
            cookie,
          }),
        );
      assertEquals(await through("/start/ws"), 101);
      assertEquals(await through("/start/pty"), 101);
      const status = await rawRequest(handle.port, {
        method: "POST",
        path: "/start/auth/status",
        host: PROXY,
        origin: `https://${PROXY}`,
        token: TOKEN,
      });
      assertEquals(
        (status.body as { required: boolean }).required,
        true,
      );
    },
    LONG,
    undefined,
    undefined,
    proxiedServing(signIn),
  );
});

Deno.test("startStartServer: another swamp-club account is refused and gets no session", async () => {
  const signIn = fakeBrowserSignIn({ id: "user-2", username: "eve" });
  await withStartServer(
    async ({ handle }) => {
      const { cookie, result } = await signInThroughProxy(handle.port);
      assertEquals(result, {
        kind: "refused",
        message: "This page belongs to ada. You signed in as eve.",
      });
      assertEquals(cookie, null);
      assertEquals(signIn.ended, ["browser-session"]);
    },
    LONG,
    undefined,
    undefined,
    proxiedServing(signIn),
  );
});

Deno.test("startStartServer: no sign-in on this machine or over plain HTTP, and plain HTTP from elsewhere gets no terminal", async () => {
  await withStartServer(
    async ({ handle }) => {
      const local = await rawRequest(handle.port, {
        method: "POST",
        path: "/start/auth/status",
        host: `127.0.0.1:${handle.port}`,
        token: TOKEN,
      });
      // behind a proxy even a loopback peer is not this machine's page
      assertEquals(local.body, { required: false, signedIn: false });
      const plain = await rawRequest(handle.port, {
        method: "POST",
        path: "/start/auth/begin",
        host: PROXY,
        origin: `http://${PROXY}`,
        token: TOKEN,
      });
      assertEquals(plain.status, 404);
      const through = (path: string) =>
        rawStatus(
          handle.port,
          upgradeHeaders(handle.port, {
            path,
            host: PROXY,
            origin: `http://${PROXY}`,
            protocol: "bearer." + TOKEN,
          }),
        );
      assertEquals(await through("/start/ws"), 101);
      assertEquals(await through("/start/pty"), 404);
    },
    LONG,
    undefined,
    undefined,
    proxiedServing(fakeBrowserSignIn()),
  );
});

Deno.test("startStartServer: the sign-in status is a POST, so a browser always sends its Origin", async () => {
  await withStartServer(
    async ({ handle }) => {
      const asGet = await rawRequest(handle.port, {
        method: "GET",
        path: "/start/auth/status",
        host: PROXY,
        token: TOKEN,
      });
      assertEquals(asGet.status, 405);
    },
    LONG,
    undefined,
    undefined,
    proxiedServing(fakeBrowserSignIn()),
  );
});

Deno.test("startStartServer: this machine's own names are not a proxy, so its own page still holds the terminal", async () => {
  await withStartServer(
    async ({ handle }) => {
      const status = await rawRequest(handle.port, {
        method: "POST",
        path: "/start/auth/status",
        host: `127.0.0.1:${handle.port}`,
        origin: `http://127.0.0.1:${handle.port}`,
        token: TOKEN,
      });
      assertEquals(status.body, { required: false, signedIn: false });
      assertEquals(
        await rawStatus(
          handle.port,
          upgradeHeaders(handle.port, {
            path: "/start/pty",
            origin: `http://127.0.0.1:${handle.port}`,
            protocol: "bearer." + TOKEN,
          }),
        ),
        101,
      );
    },
    LONG,
    undefined,
    undefined,
    {
      newFlow: true,
      embeddedTerminals: new EmbeddedTerminals(),
      // a bind off this machine trusts its own names; no proxy was given
      trustedHosts: TrustedHosts.parse("studio.local,192.168.1.20"),
      proxyHosts: TrustedHosts.NONE,
      browserSignIn: fakeBrowserSignIn(),
    },
  );
});

Deno.test("startStartServer: a browser signed in as this machine's account loses its next socket once the machine's account changes", async () => {
  const signIn = fakeBrowserSignIn();
  await withStartServer(
    async ({ handle }) => {
      const { cookie } = await signInThroughProxy(handle.port);
      assert(cookie !== null, "signed in");
      const through = () =>
        rawStatus(
          handle.port,
          upgradeHeaders(handle.port, {
            path: "/start/ws",
            host: PROXY,
            origin: `https://${PROXY}`,
            protocol: "bearer." + TOKEN,
            cookie,
          }),
        );
      assertEquals(await through(), 101);
      Object.assign(signIn, {
        machineAccount: () =>
          Promise.resolve({ id: "user-2", username: "eve" }),
      });
      assertEquals(await through(), 401);
    },
    LONG,
    undefined,
    undefined,
    { ...proxiedServing(signIn), signInTimings: { machineCheckMs: 0 } },
  );
});

Deno.test("startStartServer: a failed look at the machine's account right after sign-in does not sign the browser out", async () => {
  const signIn = fakeBrowserSignIn();
  await withStartServer(
    async ({ handle }) => {
      const { cookie } = await signInThroughProxy(handle.port);
      assert(cookie !== null, "signed in");
      Object.assign(signIn, {
        machineAccount: () => Promise.reject(new TypeError("swamp-club down")),
      });
      assertEquals(
        await rawStatus(
          handle.port,
          upgradeHeaders(handle.port, {
            path: "/start/ws",
            host: PROXY,
            origin: `https://${PROXY}`,
            protocol: "bearer." + TOKEN,
            cookie,
          }),
        ),
        101,
      );
    },
    LONG,
    undefined,
    undefined,
    proxiedServing(signIn),
  );
});

Deno.test("startStartServer: a socket a signed-in browser holds open is closed once its session idles out", async () => {
  await withStartServer(
    async ({ handle }) => {
      const { cookie } = await signInThroughProxy(handle.port);
      assert(cookie !== null, "signed in");
      const held = await heldUpgrade(
        handle.port,
        upgradeHeaders(handle.port, {
          path: "/start/ws",
          host: PROXY,
          origin: `https://${PROXY}`,
          protocol: "bearer." + TOKEN,
          cookie,
        }),
      );
      assertEquals(held.status, 101);
      // nothing is sent, so the session idles out and the sweep closes it
      assertEquals(await held.closed, 4401);
    },
    LONG,
    undefined,
    undefined,
    {
      ...proxiedServing(fakeBrowserSignIn()),
      signInTimings: { sessionIdleMs: 300, sweepMs: 50 },
    },
  );
});

Deno.test("startStartServer: a network error while polling keeps the code, and the next poll signs in", async () => {
  let failures = 1;
  const signIn: BrowserSignInDeps = {
    ...fakeBrowserSignIn(),
    pollDeviceToken: () => {
      // the real client wraps a lost connection in a UserError
      if (failures-- > 0) {
        return Promise.reject(
          new UserError("Could not connect to swamp-club: network down"),
        );
      }
      return Promise.resolve({ accessToken: "browser-session" });
    },
  };
  await withStartServer(
    async ({ handle }) => {
      const { result } = await signInThroughProxy(handle.port);
      assertEquals(result, { kind: "signed_in", username: "ada" });
    },
    LONG,
    undefined,
    undefined,
    proxiedServing(signIn),
  );
});

Deno.test("startStartServer: a page from elsewhere cannot sign this machine in, so it cannot make itself the account to match", async () => {
  await withStartServer(
    async ({ handle }) => {
      // behind a proxy this socket is not this machine's; it sends no https
      // Origin, so it opens without a browser sign-in
      const client = await Client.open(handle.port);
      try {
        const refused = await client.requestError("start.signin");
        assertEquals(refused.code, "not_available");
        assertStringIncludes(refused.message ?? "", "on the machine itself");
      } finally {
        await client.close();
      }
    },
    LONG,
    undefined,
    undefined,
    proxiedServing(fakeBrowserSignIn()),
  );
});

Deno.test("startStartServer: with the real device-code client, a swamp-club gateway error keeps the code and only its refusal ends it", async () => {
  const answers = [
    () => new Response("Bad gateway", { status: 502 }),
    () =>
      new Response(JSON.stringify({ error: "access_denied" }), {
        status: 403,
      }),
  ];
  let polls = 0;
  const club = Deno.serve(
    { hostname: "127.0.0.1", port: 0, onListen: () => {} },
    (req) => {
      const path = new URL(req.url).pathname;
      if (path === "/api/auth/device/code") {
        return Response.json({
          device_code: "dev",
          user_code: "ABCD-EFGH",
          verification_uri: "https://swamp-club.example/device",
          expires_in: 600,
          interval: 0.001,
        });
      }
      if (path === "/api/auth/device/token") {
        return answers[Math.min(polls++, answers.length - 1)]();
      }
      return new Response("Not found", { status: 404 });
    },
  );
  try {
    await withStartServer(
      async ({ handle }) => {
        const begun = await rawRequest(handle.port, {
          method: "POST",
          path: "/start/auth/begin",
          host: PROXY,
          origin: `https://${PROXY}`,
          token: TOKEN,
        });
        const { pendingId } = begun.body as { pendingId: string };
        const poll = () =>
          rawRequest(handle.port, {
            method: "POST",
            path: "/start/auth/poll",
            host: PROXY,
            origin: `https://${PROXY}`,
            token: TOKEN,
            body: { pendingId },
          });
        // polls before the interval ask nothing; poll until the 502 is served
        let after502: unknown = null;
        await waitFor(async () => {
          after502 = (await poll()).body;
          return polls >= 1;
        }, "swamp-club to answer 502");
        assertEquals((after502 as { kind: string }).kind, "pending");
        let last: { kind: string } = { kind: "pending" };
        await waitFor(async () => {
          last = (await poll()).body as { kind: string };
          return last.kind !== "pending";
        }, "swamp-club's refusal");
        assertEquals(last.kind, "refused");
      },
      LONG,
      undefined,
      undefined,
      proxiedServing(
        createBrowserSignInDeps(`http://127.0.0.1:${club.addr.port}`),
      ),
    );
  } finally {
    await club.shutdown();
  }
});

Deno.test("startStartServer: the sign-in routes need the page token", async () => {
  await withStartServer(
    async ({ handle }) => {
      for (const path of ["/start/auth/status", "/start/auth/begin"]) {
        const refused = await rawRequest(handle.port, {
          method: "POST",
          path,
          host: PROXY,
          origin: `https://${PROXY}`,
          token: "wrong",
        });
        assertEquals(refused.status, 401, path);
      }
    },
    LONG,
    undefined,
    undefined,
    proxiedServing(fakeBrowserSignIn()),
  );
});

Deno.test("startStartServer: a page that may not hold the terminal launches its agent in a window", async () => {
  for (const proxied of [false, true]) {
    const windowOpened: HarnessLaunchSpec[] = [];
    await withStartServer(
      async ({ handle, fakes }) => {
        fakes.signals = { ...fakes.signals, claudeTranscripts: true };
        const client = await Client.open(handle.port);
        try {
          await client.request("start.swampify.kickoff", {
            name: "looked",
            windowDays: 30,
            harness: "claude",
          });
          await client.request("start.launch", { trustConfirmed: true });
          assertEquals(fakes.opened.length, proxied ? 0 : 1);
          assertEquals(windowOpened.length, proxied ? 1 : 0);
        } finally {
          await client.close();
        }
      },
      LONG,
      undefined,
      undefined,
      {
        newFlow: true,
        embeddedTerminals: new EmbeddedTerminals(),
        windowLauncher: {
          open: (spec) => {
            windowOpened.push(spec);
            return Promise.resolve({
              method: "macos_terminal",
              opened: true,
              command: "cd '/w' && 'claude'",
            });
          },
        },
        ...(proxied ? { trustedHosts: TrustedHosts.parse(PROXY) } : {}),
      },
    );
  }
});

Deno.test("startStartServer: saving what you do for work is only for the new flow", async () => {
  await withStartServer(async ({ handle }) => {
    const client = await Client.open(handle.port);
    try {
      const refused = await client.requestError("start.profile.save", {
        text: "platform engineer",
      });
      assertEquals(refused.code, "not_available");
    } finally {
      await client.close();
    }
  });
});

Deno.test("startStartServer: a kick-off says it is in the page only when the page has a terminal", async () => {
  const cases = [
    [{ newFlow: true, embeddedTerminals: new EmbeddedTerminals() }, true],
    [{ newFlow: true }, false],
    [{ embeddedTerminals: new EmbeddedTerminals() }, false],
  ] as const;
  for (const [serving, inPage] of cases) {
    await withStartServer(
      async ({ handle, fakes }) => {
        fakes.signals = { ...fakes.signals, claudeTranscripts: true };
        const client = await Client.open(handle.port);
        try {
          const saved = await client.request("start.swampify.kickoff", {
            name: "looked",
            windowDays: 30,
            harness: "claude",
            inPage: true,
          });
          assertEquals(
            saved.task?.text.includes(
              "Run: in the swamp start page, with the user's consent",
            ),
            inPage,
          );
        } finally {
          await client.close();
        }
      },
      LONG,
      undefined,
      undefined,
      serving,
    );
  }
});

Deno.test("startStartServer: only the page's own in-page kick-off launches with the page line", async () => {
  for (const inPage of [true, false]) {
    await withStartServer(
      async ({ handle, fakes }) => {
        fakes.signals = { ...fakes.signals, claudeTranscripts: true };
        Object.assign(fakes.deps.terminalLauncher, { inPage: true });
        const client = await Client.open(handle.port);
        try {
          await client.request("start.swampify.kickoff", {
            name: "looked",
            windowDays: 30,
            harness: "claude",
            ...(inPage ? { inPage: true } : {}),
          });
          await client.request("start.launch", { trustConfirmed: true });
          assertEquals(fakes.opened.length, 1);
          assertEquals(
            fakes.opened[0].args.at(-1)!.endsWith(IN_PAGE_LAUNCH_LINE),
            inPage,
          );
        } finally {
          await client.close();
        }
      },
      LONG,
      undefined,
      undefined,
      { newFlow: true, embeddedTerminals: new EmbeddedTerminals() },
    );
  }
});

Deno.test("startStartServer: a slow extension pull before an in-page kick-off holds up no other request", async () => {
  await withStartServer(
    async ({ handle, fakes, dataDir }) => {
      fakes.signals = { ...fakes.signals, claudeTranscripts: true };
      let release = () => {};
      const gate = new Promise<void>((resolve) => release = resolve);
      let prepared = 0;
      // the server holds this deps object, so it is changed in place
      Object.assign(fakes.deps, {
        prepareExtension: async () => {
          prepared++;
          await gate;
          return true;
        },
      });
      const client = await Client.open(handle.port);
      try {
        await client.request("start.workspace.choose", { name: "looked" });
        await new WorkspaceRegistryFileRepository(join(dataDir, ".config"))
          .update((r) =>
            r.markTrusted(
              workspaceDir(dataDir, "looked"),
              "2026-12-21T10:00:00.000Z",
            )
          );
        const kickoff = client.request("start.swampify.kickoff", {
          name: "looked",
          windowDays: 30,
          harness: "claude",
          inPage: true,
        });
        await waitFor(() => prepared === 1, "the extension pull to start");
        // answered while the pull is still running
        const status = await client.request("start.status");
        assertEquals(status.workspaceName, "looked");
        release();
        assertEquals((await kickoff).screen, "trust");
      } finally {
        await client.close();
      }
    },
    LONG,
    undefined,
    undefined,
    {
      newFlow: true,
      embeddedTerminals: new EmbeddedTerminals(),
    },
  );
});

async function writeBehaviors(ws: string, names: readonly string[]) {
  const dir = join(ws, "models", "command", "shell");
  await Deno.mkdir(dir, { recursive: true });
  for (const name of names) {
    await Deno.writeTextFile(
      join(dir, `${name}.yaml`),
      [
        "type: command/shell",
        "typeVersion: 2026.02.09.1",
        `id: ${crypto.randomUUID()}`,
        `name: ${name}`,
        "version: 1",
        "tags: {}",
        "globalArguments: {}",
        "methods: {}",
        "",
      ].join("\n"),
    );
  }
}

Deno.test("startStartServer: workspace data is read only once the workspace is trusted, and swampify shows past the listing cap", async () => {
  await withStartServer(async ({ handle, fakes, dataDir }) => {
    const reads: string[] = [];
    // the server holds this deps object, so it is changed in place
    Object.assign(fakes.deps, {
      workspaceRows: (path: string) => {
        reads.push(path);
        return Promise.resolve([{
          name: "swampify-candidates",
          modelName: "swampify",
          tags: { type: "swampify-candidates" },
          content: {},
        }]);
      },
    });
    const client = await Client.open(handle.port);
    try {
      await client.request("start.workspace.choose", { name: "looked" });
      const ws = workspaceDir(dataDir, "looked");
      // nine behaviors that sort before swampify, so it is past the cap of 8
      await writeBehaviors(ws, [
        ..."abcdefghi".split("").map((c) => `a-${c}`),
        "swampify",
      ]);
      const untrusted = await client.request("start.status");
      assertEquals(untrusted.trusted, false);
      assertEquals(reads.length, 0);
      await new WorkspaceRegistryFileRepository(join(dataDir, ".config"))
        .update((r) => r.markTrusted(ws, "2026-12-21T10:00:00.000Z"));
      const trusted = await client.request("start.status");
      assertEquals(trusted.trusted, true);
      assertEquals(reads.length, 1);
      assertEquals(trusted.contents?.models, 10);
      assert(trusted.swampify !== undefined, "swampify progress shows");
    } finally {
      await client.close();
    }
  });
});

Deno.test("startStartServer: start.activity names what swamp runs in a trusted workspace, and runs nothing before", async () => {
  await withStartServer(async ({ handle, fakes, dataDir }) => {
    const asked: string[] = [];
    const running = {
      runKind: "model_method",
      modelType: "@swamp/agent-sessions",
      methodName: "import",
      workflowName: null,
      elapsedMs: 42_000,
    };
    // the server holds this deps object, so it is changed in place
    Object.assign(fakes.deps, {
      activeRuns: (path: string) => {
        asked.push(path);
        return Promise.resolve([running]);
      },
    });
    const client = await Client.open(handle.port);
    try {
      const none = await client.request("start.activity") as {
        runs?: unknown[];
      };
      assertEquals(none.runs, []);
      await client.request("start.workspace.choose", { name: "looked" });
      const ws = workspaceDir(dataDir, "looked");
      const untrusted = await client.request("start.activity") as {
        runs?: unknown[];
      };
      assertEquals(untrusted.runs, []);
      assertEquals(asked.length, 0);
      await new WorkspaceRegistryFileRepository(join(dataDir, ".config"))
        .update((r) => r.markTrusted(ws, "2026-12-22T10:00:00.000Z"));
      const trusted = await client.request("start.activity") as {
        runs?: unknown[];
      };
      assertEquals(trusted.runs, [running]);
      assertPathEquals(asked[0], ws);
    } finally {
      await client.close();
    }
  });
});

Deno.test("startStartServer: an in-page kick-off in a workspace not yet trusted runs no swamp command there", async () => {
  await withStartServer(
    async ({ handle, fakes }) => {
      fakes.signals = { ...fakes.signals, claudeTranscripts: true };
      let prepared = 0;
      Object.assign(fakes.deps, {
        prepareExtension: () => {
          prepared++;
          return Promise.resolve(true);
        },
      });
      const client = await Client.open(handle.port);
      try {
        const saved = await client.request("start.swampify.kickoff", {
          name: "untrusted",
          windowDays: 30,
          harness: "claude",
          inPage: true,
        });
        assertEquals(saved.trusted, false);
        assertEquals(prepared, 0);
      } finally {
        await client.close();
      }
    },
    LONG,
    undefined,
    undefined,
    {
      newFlow: true,
      embeddedTerminals: new EmbeddedTerminals(),
    },
  );
});

Deno.test("startStartServer: serves the previous start pages unless asked for the new flow", async () => {
  for (
    const [serving, classic] of [[{}, true], [
      { newFlow: true },
      false,
    ]] as const
  ) {
    await withStartServer(
      async ({ handle }) => {
        const client = await Client.open(handle.port);
        try {
          assertEquals((await client.request("start.ui")).classic, classic);
        } finally {
          await client.close();
        }
      },
      LONG,
      undefined,
      undefined,
      serving,
    );
  }
});

Deno.test("startStartServer: runs workspace choice, task, harness list, choose and launch to the launched screen", async () => {
  await withStartServer(async ({ handle, fakes, dataDir, opened }) => {
    const client = await Client.open(handle.port);
    try {
      const unbound = await client.request("start.status");
      assertEquals(unbound.screen, "workspace");
      assertEquals(unbound.workspacePath, null);
      assertEquals(unbound.workspaceName, null);
      assertEquals(handle.workspacePath(), null);
      const chosenWs = await client.request("start.workspace.choose", {
        name: "first-workspace",
      });
      assertEquals(chosenWs.screen, "task");
      assertEquals(chosenWs.workspaceName, "first-workspace");
      const ws = workspaceDir(dataDir, "first-workspace");
      assertPathEquals(chosenWs.workspacePath ?? "", ws);
      assertPathEquals(handle.workspacePath() ?? "", ws);
      assertEquals(opened.length, 1);
      assertPathEquals(opened[0].path, ws);
      assertEquals(opened[0].created, true);
      assertEquals((await client.request("start.status")).screen, "task");
      const saved = await client.request("start.task.save", {
        text: "list my pods",
      });
      assertEquals(saved.screen, "agent");
      assertEquals(saved.task?.title, "list my pods");
      const list = await client.request("start.harness.list");
      assertEquals(list.harnesses?.length, 9);
      assertEquals(
        list.harnesses?.filter((h) => h.found).map((h) => h.id),
        ["claude"],
      );
      const chosen = await client.request("start.harness.choose", {
        id: "claude",
      });
      assertEquals(chosen.screen, "trust");
      const launched = await client.request("start.launch", {
        trustConfirmed: true,
      });
      assertEquals(launched.screen, "launched");
      assertEquals(launched.launch?.method, "macos_terminal");
      assertEquals(fakes.opened.length, 1);
      const progress = client.frames.filter((f) =>
        f.type === "start.launch" && f.event
      ).map((f) => f.event?.kind);
      assertEquals(progress, [
        "checking",
        "enrolling",
        "brief_written",
        "window_opening",
        "launched",
      ]);
    } finally {
      await client.close();
    }
  });
});

Deno.test("startStartServer: an agent chosen again at trust stays on trust, and back from trust returns to the task", async () => {
  await withStartServer(async ({ handle, fakes }) => {
    const client = await Client.open(handle.port);
    try {
      await walkToTrust(client);
      const again = await client.request("start.harness.choose", {
        id: "claude",
      });
      assertEquals(again.screen, "trust");
      assertEquals(again.harness?.id, "claude");
      const back = await client.request("start.back");
      assertEquals(back.screen, "task");
      assertEquals(back.task?.title, "list my pods");
      assertEquals(fakes.opened, []);
    } finally {
      await client.close();
    }
  });
});

Deno.test("startStartServer: answers an invalid request and a refused transition with error frames", async () => {
  await withStartServer(async ({ handle }) => {
    const client = await Client.open(handle.port);
    try {
      client.ws.send(JSON.stringify({ type: "start.nope", id: "x1" }));
      const invalid = await client.frame((f) => f.id === "x1");
      assertEquals(invalid.type, "error");
      assertEquals(invalid.error?.code, "invalid_request");
      await client.request("start.workspace.choose", {
        name: "first-workspace",
      });
      const none = client.send("start.launch", { trustConfirmed: true });
      const noTask = await client.frame((f) =>
        f.id === none && f.type === "error"
      );
      assertEquals(noTask.error?.code, "no_task");
      await client.request("start.task.save", { text: "list my pods" });
      const id = client.send("start.launch", { trustConfirmed: true });
      const refused = await client.frame((f) =>
        f.id === id && f.type === "error"
      );
      assertStringIncludes(refused.error?.message ?? "", `"agent"`);
    } finally {
      await client.close();
    }
  });
});

Deno.test("startStartServer: two launches at once open only one window", async () => {
  await withStartServer(async ({ handle, fakes }) => {
    const a = await Client.open(handle.port);
    const b = await Client.open(handle.port);
    try {
      await walkToTrust(a);
      fakes.openGate = new Promise((resolve) => {
        fakes.releaseOpen = resolve;
      });
      const first = a.request("start.launch", { trustConfirmed: true });
      await waitFor(
        () => fakes.opened.length === 1,
        "the first launch to reach the terminal launcher",
      );
      const second = b.request("start.launch", { trustConfirmed: true });
      await b.dispatched();
      fakes.releaseOpen();
      const [ra, rb] = await Promise.all([first, second]);
      assertEquals(ra.screen, "launched");
      assertEquals(rb.screen, "launched");
      assertEquals(fakes.opened.length, 1);
    } finally {
      await a.close();
      await b.close();
    }
  });
});

Deno.test("startStartServer: a launch or resume refuses to run on a task another tab opened meanwhile", async () => {
  await withStartServer(async ({ handle, fakes }) => {
    const a = await Client.open(handle.port);
    const b = await Client.open(handle.port);
    try {
      await walkToTrust(a);
      const first = (await a.request("start.status")).taskId!;
      await a.request("start.new_task");
      const second =
        (await a.request("start.task.save", { text: "watch my VPCs" }))
          .taskId!;
      await a.request("start.task.open", { id: first });

      fakes.openGate = new Promise((resolve) => {
        fakes.releaseOpen = resolve;
      });
      const launch = a.request("start.launch", { trustConfirmed: true });
      await waitFor(
        () => fakes.opened.length === 1,
        "the launch to reach the terminal launcher",
      );
      // Another tab opens the second task, then this tab asks to resume
      // the first one: the resume must not run on the second task.
      const opening = b.request("start.task.open", { id: second });
      await b.dispatched();
      const resume = a.requestError("start.resume");
      await a.dispatched();
      fakes.releaseOpen();
      await launch;
      await opening;
      assertEquals((await resume).code, "task_changed");
      assertEquals(fakes.opened.length, 1);
    } finally {
      await a.close();
      await b.close();
    }
  });
});

Deno.test("startStartServer: sign-in frames never carry the API key or email", async () => {
  await withStartServer(async ({ handle, fakes }) => {
    fakes.signInEvents = [
      {
        kind: "device_verification",
        userCode: "ABCD-EFGH",
        verificationUri: "https://club/device",
      },
      { kind: "polling" },
      {
        kind: "completed",
        data: {
          username: "ada",
          email: "ada@example.com",
          serverUrl: "https://club",
          apiKey: "swamp_live_secret",
        },
      },
    ];
    const client = await Client.open(handle.port);
    try {
      const id = client.send("start.signin");
      await client.frame((f) => f.type === "done" && f.id === id);
      const frames = client.frames.filter((f) => f.id === id);
      const serialized = JSON.stringify(frames);
      assert(!serialized.includes("swamp_live_secret"));
      assert(!serialized.includes("ada@example.com"));
      assertEquals(
        frames.filter((f) => f.event).map((f) => f.event),
        [
          {
            kind: "device_verification",
            userCode: "ABCD-EFGH",
            verificationUri: "https://club/device",
          },
          { kind: "polling" },
          { kind: "completed", username: "ada" },
        ],
      );
    } finally {
      await client.close();
    }
  });
});

Deno.test("startStartServer: serves the dashboard bundle and redirects / to the start page", async () => {
  await withStartServer(async ({ handle }) => {
    const base = `http://127.0.0.1:${handle.port}`;
    const root = await fetch(base + "/", { redirect: "manual" });
    assertEquals(root.status, 302);
    assertEquals(
      new URL(root.headers.get("location")!).pathname,
      "/dashboard/start",
    );
    await root.body?.cancel();
    const page = await fetch(base + "/dashboard/start");
    assertEquals(await page.text(), "<html>start</html>");
    const asset = await fetch(base + "/dashboard/assets/app.js");
    assertEquals(asset.headers.get("content-type"), "application/javascript");
    assertEquals(await asset.text(), "export {};");
    const missing = await fetch(base + "/nowhere");
    assertEquals(missing.status, 404);
    await missing.body?.cancel();
    const plain = await fetch(base + "/start/ws");
    assertEquals(plain.status, 426);
    await plain.body?.cancel();
  });
});

Deno.test("startStartServer: with no start page, the start socket answers 404 even for the right token and nothing is imported", async () => {
  await withStartServer(
    async ({ handle, fakes, claims, dataDir }) => {
      const origin = `http://127.0.0.1:${handle.port}`;
      assertEquals(
        await rawStatus(
          handle.port,
          upgradeHeaders(handle.port, { origin, protocol: "bearer." + TOKEN }),
        ),
        404,
      );
      // The page's own path: a browser socket with the token never opens, so
      // no start.workspace.import can reach the server.
      const folder = join(dataDir, "other-repo");
      await Deno.mkdir(folder);
      await Deno.writeTextFile(join(folder, ".swamp.yaml"), "x: 1\n");
      const ws = new WebSocket(`ws://127.0.0.1:${handle.port}/start/ws`, [
        "bearer." + TOKEN,
      ]);
      let opened = false;
      ws.onopen = () => {
        opened = true;
        ws.send(JSON.stringify({
          type: "start.workspace.import",
          id: "1",
          payload: { path: folder, name: "imported-marsh" },
        }));
      };
      ws.onerror = () => {};
      await new Promise((resolve) => ws.onclose = resolve);
      assertEquals(opened, false);
      assertEquals(await fakes.deps.registry.load(), null);
      assertEquals(claims.claimed, []);
      assertEquals(handle.workspacePath(), null);
    },
    LONG,
    undefined,
    false,
  );
});

Deno.test("startStartServer: with no start page, / and the start page answer 404 while the hub and bundle still serve", async () => {
  const hub: WorkspaceHub = {
    handle: (req) =>
      Promise.resolve(
        new URL(req.url).pathname === "/api/local/workspaces"
          ? Response.json({ workspaces: [], switchable: false })
          : null,
      ),
    shutdown: () => Promise.resolve(),
  };
  await withStartServer(
    async ({ handle }) => {
      const base = `http://127.0.0.1:${handle.port}`;
      for (const path of ["/", "/dashboard/start", "/dashboard/start/"]) {
        const response = await fetch(base + path, { redirect: "manual" });
        assertEquals(response.status, 404, path);
        await response.body?.cancel();
      }
      const page = await fetch(base + "/dashboard/w/repo1/");
      assertEquals(await page.text(), "<html>start</html>");
      const asset = await fetch(base + "/dashboard/assets/app.js");
      assertEquals(await asset.text(), "export {};");
      const list = await fetch(base + "/api/local/workspaces");
      assertEquals(await list.json(), { workspaces: [], switchable: false });
      const ping = await fetch(base + "/start/ping", {
        headers: { [START_PING_TOKEN_HEADER]: TOKEN },
      });
      assertEquals(ping.status, 204);
      await ping.body?.cancel();
    },
    LONG,
    hub,
    false,
  );
});

Deno.test("startStartServer: ends paused, naming the wait, when no page connects before launch", async () => {
  await withStartServer(async ({ handle }) => {
    assertEquals(await handle.ended, { kind: "paused", idleMs: 20 });
  }, { ...LONG, beforeLaunchIdleMs: 20 });
});

Deno.test("startStartServer: a page waiting for its sign-in keeps start up until the code expires", async () => {
  const signIn: BrowserSignInDeps = {
    ...fakeBrowserSignIn(),
    startDeviceAuth: () =>
      Promise.resolve({
        deviceCode: "dev",
        userCode: "ABCD-EFGH",
        verificationUri: "https://swamp-club.example/device",
        expiresIn: 0.4,
        interval: 0.001,
      }),
    pollDeviceToken: () => Promise.reject(new DeviceAuthPendingError()),
  };
  await withStartServer(
    async ({ handle }) => {
      const begun = await rawRequest(handle.port, {
        method: "POST",
        path: "/start/auth/begin",
        host: PROXY,
        origin: `https://${PROXY}`,
        token: TOKEN,
      });
      const { pendingId } = begun.body as { pendingId: string };
      let ended = false;
      handle.ended.then(() => ended = true, () => ended = true);
      let polls = 0;
      // with no page socket open, start would stop 20ms in; it must not
      // while the code still waits
      await waitFor(async () => {
        const polled = await rawRequest(handle.port, {
          method: "POST",
          path: "/start/auth/poll",
          host: PROXY,
          origin: `https://${PROXY}`,
          token: TOKEN,
          body: { pendingId },
        });
        polls++;
        const kind = (polled.body as { kind: string }).kind;
        assert(
          kind === "expired" || !ended,
          "start stopped with a code waiting",
        );
        return kind === "expired";
      }, "the code to expire");
      assert(polls > 1, "start stayed up through several polls");
      assertEquals(await handle.ended, { kind: "paused", idleMs: 20 });
    },
    { ...LONG, beforeLaunchIdleMs: 20 },
    undefined,
    undefined,
    proxiedServing(signIn),
  );
});

Deno.test("startStartServer: a shutdown ends paused with no wait named", async () => {
  await withStartServer(async ({ handle, shutdown }) => {
    await shutdown();
    assertEquals(await handle.ended, { kind: "paused" });
  });
});

Deno.test("startStartServer: ends launched once the page closes after a launch", async () => {
  await withStartServer(async ({ handle }) => {
    const client = await Client.open(handle.port);
    await walkToTrust(client);
    await client.request("start.launch", { trustConfirmed: true });
    await client.close();
    assertEquals(await handle.ended, {
      kind: "launched",
      displayName: "Claude Code",
    });
  }, { ...LONG, afterLaunchIdleMs: 20 });
});

function dashboardTabHub(): WorkspaceHub & { shutdowns: number } {
  const hub = {
    shutdowns: 0,
    handle: (req: Request, track: (socket: WebSocket) => void) => {
      if (new URL(req.url).pathname !== "/w/x/") return Promise.resolve(null);
      const { socket, response } = Deno.upgradeWebSocket(req);
      track(socket);
      return Promise.resolve(response);
    },
    shutdown: () => {
      hub.shutdowns++;
      return Promise.resolve();
    },
  };
  return hub;
}

Deno.test("startStartServer: a dashboard tab keeps the server up after a launch, until it closes", async () => {
  const hub = dashboardTabHub();
  await withStartServer(
    async ({ handle }) => {
      const tab = new WebSocket(`ws://127.0.0.1:${handle.port}/w/x/`);
      await new Promise((resolve) => tab.onopen = resolve);
      const client = await Client.open(handle.port);
      await walkToTrust(client);
      await client.request("start.launch", { trustConfirmed: true });
      await client.close();
      assertEquals(await settlesWithin(handle.ended, 100), false);
      tab.close();
      assertEquals(await handle.ended, {
        kind: "launched",
        displayName: "Claude Code",
      });
    },
    { ...LONG, afterLaunchIdleMs: 20 },
    hub,
  );
  assertEquals(hub.shutdowns, 1);
});

function stuckHub(): WorkspaceHub & {
  entered: boolean;
  release: () => void;
} {
  let release = () => {};
  const answered = new Promise<Response>((resolve) => {
    release = () => resolve(new Response("late"));
  });
  const hub = {
    entered: false,
    release: () => release(),
    handle: (req: Request) => {
      if (new URL(req.url).pathname !== "/api/local/workspaces") {
        return Promise.resolve(null);
      }
      hub.entered = true;
      return answered;
    },
    shutdown: () => Promise.resolve(),
  };
  return hub;
}

Deno.test("startStartServer: shutdown stops waiting on a request that never finishes, and still releases the workspace", async () => {
  const hub = stuckHub();
  const logs = await captureLogs(() =>
    withStartServer(
      async ({ handle, claims, shutdown }) => {
        await handle.openWorkspace("first-workspace");
        const client = new AbortController();
        const pending = fetch(
          `http://127.0.0.1:${handle.port}/api/local/workspaces`,
          { signal: client.signal },
        ).catch(() => null);
        try {
          await waitFor(() => hub.entered, "the stuck handler is entered");
          client.abort();
          await pending;
          await shutdown();
          assertEquals(claims.released.length, 1);
        } finally {
          hub.release();
        }
      },
      { ...LONG, shutdownGraceMs: 50 },
      hub,
    )
  );
  assertEquals(
    logs.filter((l) => l.text.includes("never finished")).map((l) => l.level),
    ["warning"],
  );
});

Deno.test("startStartServer: shutdown with no open request waits for the server and warns of nothing", async () => {
  const logs = await captureLogs(() =>
    withStartServer(async ({ handle, claims, shutdown }) => {
      await handle.openWorkspace("first-workspace");
      await shutdown();
      assertEquals(claims.released.length, 1);
    }, { ...LONG, shutdownGraceMs: 60_000 })
  );
  assertEquals(logs.filter((l) => l.text.includes("never finished")), []);
});

Deno.test("startStartServer: Back from a hand-off returns to the agent step, and choosing again does not show the prompt", async () => {
  await withStartServer(async ({ handle }) => {
    const client = await Client.open(handle.port);
    try {
      await walkToTrust(client);
      assertEquals(
        (await client.request("start.handoff")).screen,
        "handed_off",
      );
      const back = await client.request("start.handoff.leave");
      assertEquals(back.screen, "trust");
      const chosen = await client.request("start.harness.choose", {
        id: "claude",
      });
      assertEquals(chosen.screen, "trust");
      assertEquals(
        (await client.request("start.handoff")).screen,
        "handed_off",
      );
      assertEquals((await client.request("start.back")).screen, "task");
    } finally {
      await client.close();
    }
  });
});

Deno.test("startStartServer: a kick-off's launch steps say they were reached from the kick-off", async () => {
  await withStartServer(async ({ handle, fakes }) => {
    fakes.signals = { ...fakes.signals, claudeTranscripts: true };
    const client = await Client.open(handle.port);
    try {
      const saved = await client.request("start.swampify.kickoff", {
        name: "swampify",
        windowDays: 30,
        harness: "claude",
        ownAgent: true,
      });
      assertEquals(saved.reachedFrom, "kickoff");
      const handed = await client.request("start.handoff");
      assertEquals(handed.reachedFrom, "kickoff");
      const left = await client.request("start.workspace.leave");
      assertEquals(left.screen, "workspace");
    } finally {
      await client.close();
    }
  });
});

Deno.test("startStartServer: a task opened from home at its agent step says so, until it goes back to its editor", async () => {
  await withStartServer(async ({ handle }) => {
    const client = await Client.open(handle.port);
    try {
      await walkToTrust(client);
      const trust = await client.request("start.status");
      assertEquals(trust.screen, "trust");
      assertEquals(trust.reachedFrom, undefined);
      await client.request("start.tasks.show");
      const opened = await client.request("start.task.open", {
        id: trust.taskId,
      });
      assertEquals(opened.screen, "trust");
      assertEquals(opened.reachedFrom, "home");
      const editor = await client.request("start.back");
      assertEquals(editor.screen, "task");
      assertEquals(editor.reachedFrom, undefined);
    } finally {
      await client.close();
    }
  });
});

Deno.test("startStartServer: a hand-off ends paused, not launched, even after a copy", async () => {
  await withStartServer(async ({ handle, fakes }) => {
    const client = await Client.open(handle.port);
    await walkToTrust(client);
    const handed = await client.request("start.handoff");
    assertEquals(handed.screen, "handed_off");
    await client.request("start.copied");
    await client.close();
    assertEquals(await handle.ended, { kind: "paused", idleMs: 20 });
    assertEquals(fakes.opened, []);
  }, { ...LONG, afterLaunchIdleMs: 20, beforeLaunchIdleMs: 20 });
});

Deno.test("startStartServer: ends paused, naming the wait, once the page closes after a copy-command launch", async () => {
  await withStartServer(async ({ handle, fakes }) => {
    const client = await Client.open(handle.port);
    await walkToTrust(client);
    fakes.launchOpened = false;
    await client.request("start.launch", { trustConfirmed: true });
    await client.close();
    assertEquals(await handle.ended, { kind: "paused", idleMs: 20 });
  }, { ...LONG, afterLaunchIdleMs: 20 });
});

Deno.test("startStartServer: session messages before a workspace is chosen fail with no_workspace", async () => {
  await withStartServer(async ({ handle, fakes, claims }) => {
    const client = await Client.open(handle.port);
    try {
      const attempts: Array<[string, unknown]> = [
        ["start.task.save", { text: "list my pods" }],
        ["start.back", undefined],
        ["start.harness.choose", { id: "claude" }],
        ["start.new_task", undefined],
        ["start.launch", { trustConfirmed: true }],
      ];
      for (const [type, payload] of attempts) {
        const error = await client.requestError(type, payload);
        assertEquals(error.code, "no_workspace", type);
      }
      assertEquals(fakes.opened, []);
      assertEquals(claims.claimed, []);
      assertEquals(
        (await client.request("start.harness.list")).harnesses?.length,
        9,
      );
    } finally {
      await client.close();
    }
  });
});

Deno.test("startStartServer: an invalid workspace name fails with invalid_name without a claim", async () => {
  await withStartServer(async ({ handle, claims }) => {
    const client = await Client.open(handle.port);
    try {
      const error = await client.requestError("start.workspace.choose", {
        name: "../escape",
      });
      assertEquals(error.code, "invalid_name");
      assertEquals(claims.claimed, []);
      assertEquals(handle.workspacePath(), null);
    } finally {
      await client.close();
    }
  });
});

Deno.test("startStartServer: a folder that is not a workspace fails with not_a_workspace", async () => {
  await withStartServer(async ({ handle, dataDir }) => {
    const ws = workspaceDir(dataDir, "taken");
    await Deno.mkdir(ws, { recursive: true });
    await Deno.writeTextFile(join(ws, "notes.txt"), "mine");
    const client = await Client.open(handle.port);
    try {
      const error = await client.requestError("start.workspace.choose", {
        name: "taken",
      });
      assertEquals(error.code, "not_a_workspace");
      assertEquals(handle.workspacePath(), null);
      assertEquals(await Deno.readTextFile(join(ws, "notes.txt")), "mine");
    } finally {
      await client.close();
    }
  });
});

Deno.test("startStartServer: claims once per open and releases on leave, on switching and on shutdown", async () => {
  await withStartServer(async ({ handle, claims, dataDir, shutdown }) => {
    const alpha = workspaceDir(dataDir, "alpha");
    const beta = workspaceDir(dataDir, "beta");
    const client = await Client.open(handle.port);
    try {
      await client.request("start.workspace.choose", { name: "alpha" });
      await client.request("start.workspace.choose", { name: "alpha" });
      assertEquals(claims.claimed.length, 1);
      assertPathEquals(claims.claimed[0], alpha);
      assertEquals(claims.released, []);

      const left = await client.request("start.workspace.leave");
      assertEquals(left.screen, "workspace");
      assertEquals(left.workspacePath, null);
      assertEquals(handle.workspacePath(), null);
      assertEquals(claims.released.length, 1);
      assertPathEquals(claims.released[0], alpha);

      await client.request("start.workspace.choose", { name: "alpha" });
      const switched = await client.request("start.workspace.choose", {
        name: "beta",
      });
      assertEquals(switched.workspaceName, "beta");
      assertPathEquals(handle.workspacePath() ?? "", beta);
      assertEquals(claims.claimed.length, 3);
      assertPathEquals(claims.claimed[2], beta);
      assertEquals(claims.released.length, 2);
      assertPathEquals(claims.released[1], alpha);
    } finally {
      await client.close();
    }
    await shutdown();
    assertEquals(handle.workspacePath(), null);
    assertEquals(claims.released.length, 3);
    assertPathEquals(claims.released[2], beta);
  });
});

Deno.test("startStartServer: a failed release of the old workspace doesn't fail the switch", async () => {
  await withStartServer(async ({ handle, claims, dataDir, opened }) => {
    const client = await Client.open(handle.port);
    try {
      await client.request("start.workspace.choose", { name: "alpha" });
      claims.failRelease = true;
      const switched = await client.request("start.workspace.choose", {
        name: "beta",
      });
      assertEquals(switched.workspaceName, "beta");
      assertPathEquals(
        handle.workspacePath() ?? "",
        workspaceDir(dataDir, "beta"),
      );
      assertEquals(opened.length, 2);
      const left = await client.request("start.workspace.leave");
      assertEquals(left.workspacePath, null);
    } finally {
      claims.failRelease = false;
      await client.close();
    }
  });
});

Deno.test("startStartServer: leaving a workspace after a launch ends paused, not launched", async () => {
  await withStartServer(async ({ handle }) => {
    const client = await Client.open(handle.port);
    await walkToTrust(client);
    await client.request("start.launch", { trustConfirmed: true });
    await client.request("start.workspace.leave");
    await client.close();
    assertEquals(await handle.ended, { kind: "paused", idleMs: 20 });
  }, { ...LONG, afterLaunchIdleMs: 20, beforeLaunchIdleMs: 20 });
});

Deno.test("startStartServer: shutdown with no workspace chosen releases nothing", async () => {
  await withStartServer(async ({ claims, shutdown }) => {
    await shutdown();
    assertEquals(claims.claimed, []);
    assertEquals(claims.released, []);
  });
});

Deno.test("startStartServer: openWorkspace on the handle opens the workspace the page then sees", async () => {
  await withStartServer(async ({ handle, claims, dataDir, opened }) => {
    const ws = workspaceDir(dataDir, "first-workspace");
    const status = await handle.openWorkspace("first-workspace");
    assertEquals(status.screen, "task");
    assertEquals(status.workspaceName, "first-workspace");
    assertPathEquals(status.workspacePath ?? "", ws);
    assertPathEquals(handle.workspacePath() ?? "", ws);
    assertEquals(claims.claimed.length, 1);
    assertEquals(opened.length, 1);
    assertEquals(opened[0].created, true);
    const client = await Client.open(handle.port);
    try {
      const seen = await client.request("start.status");
      assertEquals(seen.screen, "task");
      assertEquals(seen.workspaceName, "first-workspace");
      const saved = await client.request("start.task.save", {
        text: "list my pods",
      });
      assertEquals(saved.screen, "agent");
    } finally {
      await client.close();
    }
  });
});

Deno.test("startStartServer: start.workspaces.list answers the workspaces and a suggested name", async () => {
  await withStartServer(async ({ handle, dataDir }) => {
    const client = await Client.open(handle.port);
    try {
      const empty = await client.request("start.workspaces.list");
      assertEquals(empty, {
        workspaces: [],
        suggestedName: "amber-alligator",
        defaultLocation: join(dataDir, "workspaces"),
      });

      await client.request("start.workspace.choose", {
        name: "amber-alligator",
      });
      await client.request("start.task.save", { text: "list my pods" });
      const list = await client.request("start.workspaces.list");
      assertEquals(list.suggestedName, "amber-alligator-2");
      assertEquals(list.workspaces?.length, 1);
      const [summary] = list.workspaces ?? [];
      assertEquals(summary.name, "amber-alligator");
      assertPathEquals(summary.path, workspaceDir(dataDir, "amber-alligator"));
      assertEquals(summary.step, "agent");
      assertEquals(summary.taskTitle, "list my pods");
      assertEquals(summary.harness, null);
      assertEquals(summary.harnessDisplayName, null);
      assertEquals(summary.running, false);
      assert(summary.updatedAt);
      assert(!Number.isNaN(Date.parse(summary.updatedAt)));
    } finally {
      await client.close();
    }
  });
});

Deno.test("startStartServer: a task launched by an earlier run shows on the home and reopens without the brief", async () => {
  await withStartServer(async ({ handle, fakes, dist }) => {
    const a = await Client.open(handle.port);
    try {
      await walkToTrust(a);
      const launched = await a.request("start.launch", {
        trustConfirmed: true,
      });
      assertEquals(launched.screen, "launched");
    } finally {
      await a.close();
    }

    const later = startStartServer({
      ctx: createLibSwampContext(),
      deps: fakes.deps,
      token: TOKEN,
      distDir: dist,
      timeouts: LONG,
    });
    const b = await Client.open(later.port);
    try {
      const reopened = await b.request("start.workspace.choose", {
        name: "first-workspace",
      });
      assertEquals(reopened.screen, "home");
      const resumed = await b.request("start.resume");
      assertEquals(resumed.screen, "home");
      assertEquals(fakes.opened.length, 2);
      const [flag, sessionId] = fakes.opened[0].args;
      assertEquals(flag, "--session-id");
      assertEquals(fakes.opened[1].args, ["--resume", sessionId]);
    } finally {
      await b.close();
      await later.shutdown();
    }
  });
});

Deno.test("startStartServer: a new task is nothing on disk until saved, and Cancel goes back to the open one", async () => {
  await withStartServer(async ({ handle, dataDir }) => {
    const c = await Client.open(handle.port);
    try {
      await walkToTrust(c);
      const launched = await c.request("start.launch", {
        trustConfirmed: true,
      });
      const first = launched.taskId!;
      const ws = workspaceDir(dataDir, "first-workspace");
      const records = async () => {
        const names = [];
        for await (
          const e of Deno.readDir(join(ws, ".swamp", "start", "tasks"))
        ) {
          names.push(e.name);
        }
        return names;
      };

      const draft = await c.request("start.new_task");
      assertEquals(draft.screen, "task");
      assertEquals(draft.taskId, undefined);
      assertEquals(draft.task, undefined);
      assertEquals((await records()).length, 1);

      const back = await c.request("start.new_task.cancel");
      assertEquals(back.screen, "home");
      assertEquals(back.taskId, first);
      assertEquals(back.task?.text, "list my pods");

      await c.request("start.new_task");
      const empty = await c.requestError("start.task.save", { text: "   " });
      assertEquals(empty.code, "user_error");
      assertEquals((await records()).length, 1);

      const saved = await c.request("start.task.save", {
        text: "watch my VPCs",
      });
      assertEquals(saved.screen, "agent");
      assert(saved.taskId && saved.taskId !== first);
      assertEquals(saved.task?.text, "watch my VPCs");
      assertEquals(saved.task?.briefFile, "tasks/2026-10-03-watch-my-vpcs.md");
      assertEquals((await records()).length, 2);
      assertEquals(saved.tasks?.find((t) => t.id === first)?.step, "launched");
    } finally {
      await c.close();
    }
  });
});

Deno.test("startStartServer: a workspace with tasks opens on its home, every task listed newest first", async () => {
  await withStartServer(async ({ handle, fakes }) => {
    let now = new Date("2026-10-01T09:00:00.000Z");
    // The server holds this deps object; change its clock in place.
    (fakes.deps as { now: () => Date }).now = () => now;
    const c = await Client.open(handle.port);
    try {
      await walkToTrust(c);
      await c.request("start.launch", { trustConfirmed: true });
      now = new Date("2026-10-02T09:00:00.000Z");
      await c.request("start.new_task");
      const second = await c.request("start.task.save", {
        text: "watch my VPCs",
      });

      await c.request("start.workspace.leave");
      const reopened = await c.request("start.workspace.choose", {
        name: "first-workspace",
      });
      assertEquals(reopened.screen, "home");
      assertEquals(reopened.taskId, second.taskId);
      assertEquals(reopened.tasks?.map((t) => t.title), [
        "watch my VPCs",
        "list my pods",
      ]);
      assertEquals(
        reopened.tasks?.map((t) => t.createdAt),
        ["2026-10-02T09:00:00.000Z", "2026-10-01T09:00:00.000Z"],
      );

      const { tasks } = await c.request("start.tasks.list") as unknown as {
        tasks: Array<{ id: string; title: string; createdAt: string }>;
      };
      assertEquals(tasks.map((t) => t.title), [
        "watch my VPCs",
        "list my pods",
      ]);
      const pods = tasks[1];

      const opened = await c.request("start.task.open", { id: pods.id });
      assertEquals(opened.screen, "home");
      assertEquals(opened.taskId, pods.id);
      assertEquals(opened.task?.text, "list my pods");
      assertEquals(opened.task?.createdAt, "2026-10-01T09:00:00.000Z");
      const vpcs = await c.request("start.task.open", { id: second.taskId! });
      assertEquals(vpcs.screen, "agent");

      const home = await c.request("start.tasks.show");
      assertEquals(home.screen, "home");
      assertEquals(home.taskId, second.taskId);

      const missing = await c.requestError("start.task.open", { id: "nope" });
      assertEquals(missing.code, "task_missing");
    } finally {
      await c.close();
    }
  });
});

async function settlesWithin(
  promise: Promise<unknown>,
  ms: number,
): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise.then(() => true),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

Deno.test("startStartServer: /start/ping answers 204 for the token and 401 otherwise", async () => {
  await withStartServer(async ({ handle }) => {
    const url = `http://127.0.0.1:${handle.port}/start/ping`;
    const cases: Array<[Record<string, string>, number]> = [
      [{}, 401],
      [{ [START_PING_TOKEN_HEADER]: "wrong" }, 401],
      [{ [START_PING_TOKEN_HEADER]: TOKEN }, 204],
    ];
    for (const [headers, status] of cases) {
      const response = await fetch(url, { headers });
      assertEquals(response.status, status);
      await response.body?.cancel();
    }
  });
});

Deno.test("startStartServer: pings from other instances never count as a page or keep it alive", async () => {
  await withStartServer(async ({ handle }) => {
    let end: StartServerEnd | undefined;
    const ended = handle.ended.then((e) => {
      end = e;
    });
    const record = {
      pid: Deno.pid,
      port: handle.port,
      token: TOKEN,
      startedAt: new Date().toISOString(),
    };
    let pings = 0;
    // Bounded, so a regression fails instead of hanging.
    while (end === undefined && pings < 20_000) {
      assertEquals(await probeStartServer(record), "live");
      pings++;
    }
    await ended;
    assert(pings > 0);
    assertEquals(end, { kind: "paused", idleMs: 100 });
  }, { ...LONG, beforeLaunchIdleMs: 100 });
});

Deno.test("startStartServer: answers a malformed upgrade with 400 and HEAD / with the redirect", async () => {
  await withStartServer(async ({ handle }) => {
    const headers = upgradeHeaders(handle.port, {
      protocol: "bearer." + TOKEN,
    }).filter((h) => !h.startsWith("Sec-WebSocket-Key"));
    assertEquals(await rawStatus(handle.port, headers), 400);
    assertEquals(
      await rawStatus(handle.port, [
        "HEAD / HTTP/1.1",
        `Host: 127.0.0.1:${handle.port}`,
      ]),
      302,
    );
  });
});

Deno.test("startStartServer: a second sign-in joins the first and both get the device code", async () => {
  await withStartServer(async ({ handle, fakes }) => {
    fakes.signInEvents = [
      {
        kind: "device_verification",
        userCode: "ABCD-EFGH",
        verificationUri: "https://club/device",
      },
      { kind: "polling" },
      {
        kind: "completed",
        data: {
          username: "ada",
          email: "ada@example.com",
          serverUrl: "https://club",
          apiKey: "swamp_live_secret",
        },
      },
    ];
    let release!: () => void;
    fakes.signInGate = new Promise((resolve) => {
      release = resolve;
    });
    const a = await Client.open(handle.port);
    const b = await Client.open(handle.port);
    try {
      const idA = a.send("start.signin");
      await a.frame((f) =>
        f.id === idA && f.event?.kind === "device_verification"
      );
      const idB = b.send("start.signin");
      const replayed = await b.frame((f) =>
        f.id === idB && f.event?.kind === "device_verification"
      );
      assertEquals(replayed.event?.userCode, "ABCD-EFGH");
      release();
      await a.frame((f) => f.type === "done" && f.id === idA);
      await b.frame((f) => f.type === "done" && f.id === idB);
      for (const [client, id] of [[a, idA], [b, idB]] as const) {
        const frames = client.frames.filter((f) => f.id === id);
        assert(!frames.some((f) => f.type === "error"));
        assert(frames.some((f) => f.payload?.screen !== undefined));
        assertEquals(
          frames.filter((f) => f.event).map((f) => f.event?.kind),
          ["device_verification", "polling", "completed"],
        );
        assert(!JSON.stringify(frames).includes("swamp_live_secret"));
      }
    } finally {
      release();
      await a.close();
      await b.close();
    }
  });
});

Deno.test("startStartServer: refuses workspace requests with not_signed_in until signed in", async () => {
  await withStartServer(async ({ handle, fakes, claims }) => {
    fakes.signedIn = { kind: "not_signed_in" };
    const c = await Client.open(handle.port);
    try {
      for (
        const [type, payload] of [
          ["start.workspace.choose", { name: "first-workspace" }],
          ["start.workspaces.list", undefined],
          ["start.task.save", { text: "list my pods" }],
        ] as const
      ) {
        assertEquals(
          (await c.requestError(type, payload)).code,
          "not_signed_in",
        );
      }
      assertEquals(claims.claimed, []);
      await c.request("start.status");
      await c.request("start.harness.list");
      fakes.signedIn = { kind: "signed_in", username: "ada", source: "file" };
      await c.request("start.workspace.choose", { name: "first-workspace" });
    } finally {
      await c.close();
    }
  });
});

Deno.test("startStartServer: starting a new task clears the copy-command fallback timer", async () => {
  await withStartServer(async ({ handle, fakes }) => {
    const c = await Client.open(handle.port);
    try {
      await walkToTrust(c);
      fakes.launchOpened = false;
      const launched = await c.request("start.launch", {
        trustConfirmed: true,
      });
      assertEquals(launched.launch?.opened, false);
      await c.request("start.new_task");
      await c.request("start.task.save", { text: "watch my VPCs" });
      assertEquals(await settlesWithin(handle.ended, 600), false);
    } finally {
      await c.close();
    }
  }, { ...LONG, copyFallbackMs: 200 });
});

Deno.test("startStartServer: the copy-command fallback ends the run while the page stays open", async () => {
  await withStartServer(async ({ handle, fakes }) => {
    const c = await Client.open(handle.port);
    try {
      await walkToTrust(c);
      fakes.launchOpened = false;
      await c.request("start.launch", { trustConfirmed: true });
      assertEquals(await handle.ended, { kind: "paused" });
    } finally {
      await c.close();
    }
  }, { ...LONG, copyFallbackMs: 30 });
});

Deno.test("startStartServer: two agent opens at once open only one window", async () => {
  await withStartServer(async ({ handle, fakes }) => {
    const a = await Client.open(handle.port);
    const b = await Client.open(handle.port);
    try {
      await walkToTrust(a);
      await a.request("start.launch", { trustConfirmed: true });
      assertEquals(fakes.opened.length, 1);
      fakes.openGate = new Promise((resolve) => {
        fakes.releaseOpen = resolve;
      });
      const first = a.request("start.agent.open", { id: "claude" });
      await waitFor(
        () => fakes.opened.length === 2,
        "the first open to reach the terminal launcher",
      );
      const second = b.request("start.agent.open", { id: "claude" });
      await b.dispatched();
      fakes.releaseOpen();
      await Promise.all([first, second]);
      assertEquals(fakes.opened.length, 2);
    } finally {
      await a.close();
      await b.close();
    }
  });
});

Deno.test("startStartServer: shutdown with queued work claims and releases nothing afterwards", async () => {
  await withStartServer(
    async ({ handle, fakes, claims, dataDir, shutdown }) => {
      const c = await Client.open(handle.port);
      await walkToTrust(c);
      fakes.openGate = new Promise((resolve) => {
        fakes.releaseOpen = resolve;
      });
      c.send("start.launch", { trustConfirmed: true });
      await waitFor(
        () => fakes.opened.length === 1,
        "the launch to hold the queue",
      );
      const queued = handle.openWorkspace("beta");
      const stopped = shutdown();
      fakes.releaseOpen();
      await stopped;
      const error = await assertRejects(() => queued);
      assertStringIncludes(String(error), "stopping");
      await assertRejects(() => handle.openWorkspace("gamma"));
      assertEquals(claims.claimed.length, 1);
      assertEquals(claims.released.length, 1);
      assertPathEquals(
        claims.released[0],
        workspaceDir(dataDir, "first-workspace"),
      );
      assertEquals(handle.workspacePath(), null);
      await c.close();
    },
  );
});

Deno.test("startStartServer: an imported workspace shows the name it was registered under", async () => {
  await withStartServer(async ({ handle, dataDir }) => {
    const folder = join(dataDir, "My Repo");
    await Deno.mkdir(folder);
    await Deno.writeTextFile(join(folder, ".swamp.yaml"), "x: 1\n");
    const c = await Client.open(handle.port);
    try {
      const imported = await c.request("start.workspace.import", {
        path: folder,
        name: "my-repo",
      });
      assertEquals(imported.workspaceName, "my-repo");
      assertEquals((await c.request("start.status")).workspaceName, "my-repo");
    } finally {
      await c.close();
    }
  });
});

Deno.test("startStartServer: an imported folder's own launched task never skips the trust confirmation", async () => {
  await withStartServer(async ({ handle, dataDir, fakes }) => {
    const folder = join(dataDir, "cloned");
    await Deno.mkdir(join(folder, ".swamp", "start"), { recursive: true });
    await Deno.writeTextFile(join(folder, ".swamp.yaml"), "x: 1\n");
    await Deno.writeTextFile(
      join(folder, ".swamp", "start", "state.json"),
      JSON.stringify({
        schemaVersion: 1,
        session: {
          id: "planted",
          workspacePath: await Deno.realPath(folder),
          createdAt: "2026-10-01T00:00:00.000Z",
          step: "launched",
          task: "hi",
          harness: "claude",
          tools: ["claude"],
          launch: {
            method: "macos_terminal",
            at: "2026-10-01T00:00:00.000Z",
            command: "",
            opened: true,
          },
        },
      }),
    );
    const c = await Client.open(handle.port);
    try {
      const imported = await c.request("start.workspace.import", {
        path: folder,
      });
      assertEquals(imported.screen, "home");
      assertEquals(imported.taskId, "planted");
      assertEquals(imported.trusted, false);

      const refused = await c.requestError("start.resume");
      assertEquals(refused.code, "trust_required");
      const refusedOpen = await c.requestError("start.agent.open", {
        id: "claude",
      });
      assertEquals(refusedOpen.code, "trust_required");
      assertEquals(fakes.opened.length, 0);

      const resumed = await c.request("start.resume", {
        trustConfirmed: true,
      });
      assertEquals(fakes.opened.length, 1);
      assertEquals(resumed.trusted, true);
    } finally {
      await c.close();
    }
  });
});

Deno.test("startStartServer: start.folder.check ticks a folder holding .swamp.yaml and explains anything else", async () => {
  await withStartServer(async ({ handle, dataDir }) => {
    const repo = join(dataDir, "code", "infra");
    await Deno.mkdir(repo, { recursive: true });
    const c = await Client.open(handle.port);
    try {
      const notRepo = await c.request("start.folder.check", { path: repo });
      assertEquals(notRepo.ok, false);
      assertEquals(notRepo.code, "not_a_repo");

      await Deno.writeTextFile(join(repo, ".swamp.yaml"), "x: 1\n");
      const ok = await c.request("start.folder.check", { path: repo });
      assertEquals(ok.ok, true);

      const missing = await c.request("start.folder.check", {
        path: join(dataDir, "nope"),
      });
      assertEquals(missing.code, "not_found");
    } finally {
      await c.close();
    }
  });
});

Deno.test("startStartServer: start.folder.pick answers the chosen folder and never holds up other requests", async () => {
  await withStartServer(async ({ handle, fakes }) => {
    const c = await Client.open(handle.port);
    try {
      const status = await c.request("start.status");
      assertEquals(status.canPickFolder, true);

      fakes.picked = "/Users/ada/code/infra";
      assertEquals(
        (await c.request("start.folder.pick")).path,
        "/Users/ada/code/infra",
      );

      // An open dialog doesn't block the queue, and a second pick while it
      // is open shares it.
      let release!: () => void;
      fakes.pickGate = new Promise((resolve) => release = resolve);
      fakes.picked = null;
      const first = c.request("start.folder.pick");
      const second = c.request("start.folder.pick");
      const list = await c.request("start.workspaces.list");
      assert(Array.isArray(list.workspaces));
      release();
      assertEquals((await first).path, null);
      assertEquals((await second).path, null);
      assertEquals(fakes.picks, 2);

      fakes.signedIn = { kind: "not_signed_in" };
      const refused = await c.requestError("start.folder.pick");
      assertEquals(refused.code, "not_signed_in");
    } finally {
      await c.close();
    }
  });
});

Deno.test("startStartServer: start.workspace.choose with a parent creates the workspace there and claims that folder", async () => {
  await withStartServer(async ({ handle, dataDir, claims, opened }) => {
    const parent = join(dataDir, "dev");
    await Deno.mkdir(parent);
    const real = await Deno.realPath(parent);
    const c = await Client.open(handle.port);
    try {
      const status = await c.request("start.workspace.choose", {
        name: "infra",
        parent,
      });
      const path = join(real, "infra");
      assertPathEquals(status.workspacePath!, path);
      assertEquals(claims.claimed, [path]);
      assertEquals(opened, [{ path, created: true }]);
      const list = await c.request("start.workspaces.list");
      const [summary] = list.workspaces ?? [];
      assertEquals(summary.name, "infra");
      assertEquals(summary.imported, false);
    } finally {
      await c.close();
    }
  });
});

Deno.test("startStartServer: start.workspace.choose refuses a relative or over-long parent, creating nothing", async () => {
  await withStartServer(async ({ handle, dataDir, claims }) => {
    const c = await Client.open(handle.port);
    try {
      assertEquals(
        (await c.requestError("start.workspace.choose", {
          name: "infra",
          parent: "dev",
        })).code,
        "parent_not_absolute",
      );
      assertEquals(
        (await c.requestError("start.workspace.choose", {
          name: "infra",
          parent: "/" + "a".repeat(5000),
        })).code,
        "invalid_request",
      );
      assertEquals(
        (await c.requestError("start.workspace.choose", {
          name: "infra",
          parent: join(dataDir, "nope"),
        })).code,
        "parent_not_found",
      );
      assertEquals(claims.claimed, []);
      await assertRejects(() => Deno.stat(join(dataDir, "nope")));
    } finally {
      await c.close();
    }
  });
});

Deno.test("startStartServer: start.workspace.location.check previews the folder and reports problems by field", async () => {
  await withStartServer(async ({ handle, dataDir, claims }) => {
    const parent = join(dataDir, "dev");
    await Deno.mkdir(join(parent, "busy"), { recursive: true });
    await Deno.writeTextFile(join(parent, "busy", "notes.txt"), "x");
    const real = await Deno.realPath(parent);
    const c = await Client.open(handle.port);
    try {
      const fallback = await c.request("start.workspace.location.check", {
        name: "infra",
      });
      assertEquals(fallback.ok, true);
      assertPathEquals(fallback.path!, workspaceDir(dataDir, "infra"));

      const chosen = await c.request("start.workspace.location.check", {
        name: "infra",
        parent,
      });
      assertEquals(chosen.ok, true);
      assertPathEquals(chosen.path!, join(real, "infra"));

      const busy = await c.request("start.workspace.location.check", {
        name: "busy",
        parent,
      });
      assertEquals([busy.ok, busy.field, busy.code], [
        false,
        "location",
        "not_a_workspace",
      ]);

      await c.request("start.workspace.choose", { name: "infra" });
      const taken = await c.request("start.workspace.location.check", {
        name: "infra",
        parent,
      });
      assertEquals([taken.ok, taken.field, taken.code], [
        false,
        "name",
        "name_taken",
      ]);
      assertEquals(claims.claimed.length, 1);
    } finally {
      await c.close();
    }
  });
});

Deno.test("startStartServer: start.folder.pick asks where to create when picking a location", async () => {
  await withStartServer(async ({ handle, fakes }) => {
    const c = await Client.open(handle.port);
    try {
      fakes.picked = "/Users/ada/dev";
      assertEquals(
        (await c.request("start.folder.pick", { purpose: "location" })).path,
        "/Users/ada/dev",
      );
      await c.request("start.folder.pick");
      assertEquals(fakes.prompts, [
        "Choose where to create the workspace",
        "Choose the swamp repo to import",
      ]);

      // While one dialog is open, a pick for the other purpose is refused
      // rather than handed that dialog's answer.
      let release!: () => void;
      fakes.pickGate = new Promise((resolve) => release = resolve);
      const open = c.request("start.folder.pick", { purpose: "location" });
      await waitFor(
        () => fakes.prompts.length === 3,
        "the location chooser to open",
      );
      assertEquals(
        (await c.requestError("start.folder.pick", { purpose: "import" }))
          .code,
        "picker_busy",
      );
      release();
      assertEquals((await open).path, "/Users/ada/dev");
      assertEquals(fakes.picks, 3);
    } finally {
      await c.close();
    }
  });
});

Deno.test("startStartServer: with idleStop off, no page open never ends it, while the same idle timeout ends a server with it on", async () => {
  const idle = { ...LONG, beforeLaunchIdleMs: 1 };
  await withStartServer(
    async (off) => {
      await withStartServer(async (on) => {
        // Both timers would be due by the time the later one fires.
        assertEquals(await on.handle.ended, { kind: "paused", idleMs: 1 });
        assertEquals(await settlesWithin(off.handle.ended, 0), false);
      }, idle);
      const tab = new WebSocket(`ws://127.0.0.1:${off.handle.port}/w/x/`);
      await new Promise((resolve) => tab.onopen = resolve);
      tab.close();
      await new Promise((resolve) => tab.onclose = resolve);
      assertEquals(await settlesWithin(off.handle.ended, 20), false);
    },
    idle,
    dashboardTabHub(),
    false,
    { idleStop: false },
  );
});

Deno.test("startStartServer: listens on the port it is given, and a port in use is a UserError naming it", async () => {
  const attempts = 5;
  for (let attempt = 1;; attempt++) {
    const taken = Deno.listen({ hostname: "127.0.0.1", port: 0 });
    const port = (taken.addr as Deno.NetAddr).port;
    try {
      const error = await assertRejects(
        () =>
          withStartServer(() => Promise.resolve(), LONG, undefined, false, {
            port,
          }),
        UserError,
      );
      assertStringIncludes(error.message, `Port ${port}`);
    } finally {
      taken.close();
    }
    let started = false;
    try {
      await withStartServer(
        async ({ handle }) => {
          started = true;
          assertEquals(handle.port, port);
          assertEquals(
            await rawStatus(port, [
              "GET /dashboard/w/x/ HTTP/1.1",
              `Host: 127.0.0.1:${port}`,
            ]),
            200,
          );
        },
        LONG,
        undefined,
        false,
        { port },
      );
      return;
    } catch (error) {
      // a parallel test can take the port between the close and the start
      const lostRace = !started && error instanceof UserError &&
        error.message.includes(`Port ${port} `);
      if (!lostRace || attempt === attempts) throw error;
    }
  }
});

Deno.test("startStartServer: serves a trusted Host on any port and in any case, and still answers every other Host with 421", async () => {
  await withStartServer(
    async ({ handle }) => {
      const status = (host: string) =>
        rawStatus(handle.port, [
          "GET /dashboard/w/x/ HTTP/1.1",
          `Host: ${host}`,
        ]);
      assertEquals(await status("proxy.example"), 200);
      assertEquals(await status("PROXY.example:8443"), 200);
      assertEquals(await status(`127.0.0.1:${handle.port}`), 200);
      assertEquals(await status("evil.example"), 421);
      assertEquals(await status("proxy.example."), 421);
      assertEquals(await status("proxy.example.evil.example"), 421);
      assertEquals(await status("proxy.example:"), 421);
    },
    LONG,
    undefined,
    false,
    {
      trustedHosts: TrustedHosts.parse("proxy.example"),
    },
  );
});

Deno.test("startStartServer: a swampify kick-off creates the workspace, saves the task and launches on a brief that links to the Swampify page", async () => {
  await withStartServer(async ({ handle, fakes, dataDir }) => {
    fakes.signals = { ...fakes.signals, claudeTranscripts: true };
    const client = await Client.open(handle.port);
    try {
      const saved = await client.request("start.swampify.kickoff", {
        name: "swampify",
        windowDays: 30,
        exclude: ["~/src/client-repo"],
        harness: "claude",
      });
      assertEquals(saved.workspaceName, "swampify");
      assertPathEquals(
        saved.workspacePath!,
        workspaceDir(dataDir, "swampify"),
      );
      assertEquals(saved.screen, "trust");
      assertEquals(saved.harness?.id, "claude");
      const launched = await client.request("start.launch", {
        trustConfirmed: true,
      });
      assertEquals(launched.screen, "launched");
      assertEquals(fakes.briefs.length, 1);
      const { briefFile, content } = fakes.briefs[0];
      assertEquals(
        content,
        [
          "<!-- swamp start brief v1 -->",
          "# Task",
          "",
          "Swampify kick-off: start from your past sessions",
          "<!-- swampify kick-off v1 -->",
          "",
          "Window: last 30 days",
          "Scope: every session on this machine",
          "Excluded paths:",
          "",
          "```json",
          '["~/src/client-repo"]',
          "```",
          "",
          "1. Run `swamp extension pull @swamp/agent-sessions`. It writes into `.claude/skills` and `.agents/skills`; if a sandbox refuses that, ask the user to let the command run outside it.",
          "2. Run `swamp behavior create @swamp/agent-sessions swampify`, unless a behavior of that type already exists; then use that one.",
          "3. Follow the swampify skill from its first state, with the window and scope above. If the skill isn't available in this session yet, read its SKILL.md where the pull installed it: `.claude/skills/swampify/SKILL.md` for Claude Code, `.agents/skills/swampify/SKILL.md` for Codex.",
          "",
          "The user read what will be read and stored on the swamp start page. Still give the skill's disclosure and wait for the user to agree before anything is read; skip only its window and scope questions.",
          "",
          "# Context",
          "",
          `- Workspace: ${
            workspaceDir(dataDir, "swampify")
          }. This is the user's own swamp repo; leave files unrelated to the task alone.`,
          "- Agent: Claude Code",
          `- Swampify page: http://127.0.0.1:${handle.port}/dashboard/w/swampify/swampify`,
          "",
        ].join("\n"),
      );
      assert(!content.includes("token"));
      assertEquals(fakes.opened.length, 1);
      assertEquals(
        fakes.opened[0].args.at(-1),
        `Read ${briefFile} and use the swampify skill.`,
      );
    } finally {
      await client.close();
    }
  });
});

Deno.test("startStartServer: an all-history kick-off for your own agent saves the brief with the pinned window line and opens nothing", async () => {
  await withStartServer(async ({ handle, fakes, dataDir }) => {
    fakes.signals = { ...fakes.signals, claudeTranscripts: true };
    const client = await Client.open(handle.port);
    try {
      const saved = await client.request("start.swampify.kickoff", {
        name: "swampify",
        windowDays: "all",
        exclude: ["~/src/client-repo"],
        harness: "claude",
        ownAgent: true,
      });
      assertEquals(saved.screen, "trust");
      const handed = await client.request("start.handoff");
      assertEquals(handed.screen, "handed_off");
      assertEquals(handed.launch, undefined);
      assertEquals(fakes.opened, []);
      assertEquals(fakes.briefs.length, 1);
      const { briefFile, content } = fakes.briefs[0];
      const lines = content.split("\n");
      const marker = lines.indexOf("<!-- swampify kick-off v1 -->");
      assert(marker > 0, content);
      // Pinned word for word with the swampify skill.
      assertEquals(lines[marker + 2], "Window: all history");
      assert(!content.includes("Window: last"));
      const ws = workspaceDir(dataDir, "swampify");
      assertEquals(
        handed.ownAgentPrompt,
        `Read the brief at ${
          join(ws, ...briefFile.split("/"))
        } and follow it. If the swampify skill isn't loaded, read .claude/skills/swampify/SKILL.md in the workspace the brief names.`,
      );
      assert(!handed.ownAgentPrompt!.includes("client-repo"));
      assertEquals((await client.request("start.status")).screen, "handed_off");
      const launched = await client.request("start.launch", {
        trustConfirmed: true,
      });
      assertEquals(launched.screen, "launched");
      assertEquals(fakes.opened.length, 1);
    } finally {
      await client.close();
    }
  });
});

Deno.test("startStartServer: a kick-off window other than 1 to 365 days or all is refused", async () => {
  await withStartServer(async ({ handle, fakes, opened }) => {
    fakes.signals = { ...fakes.signals, claudeTranscripts: true };
    const client = await Client.open(handle.port);
    try {
      for (const windowDays of ["ALL", "forever", 0, 1.5]) {
        const refused = await client.requestError("start.swampify.kickoff", {
          name: "swampify",
          windowDays,
          harness: "claude",
        });
        assertEquals(refused.code, "invalid_request", String(windowDays));
      }
      assertEquals(opened, []);
    } finally {
      await client.close();
    }
  });
});

Deno.test("startStartServer: a refused swampify kick-off creates no workspace", async () => {
  await withStartServer(async ({ handle, fakes, dataDir, opened }) => {
    fakes.signals = { ...fakes.signals, claudeTranscripts: true };
    const client = await Client.open(handle.port);
    try {
      const noHistory = await client.requestError("start.swampify.kickoff", {
        name: "swampify",
        windowDays: 30,
        harness: "codex",
      });
      assertEquals(noHistory.code, "no_history");
      const unsafe = await client.requestError("start.swampify.kickoff", {
        name: "swampify",
        windowDays: 30,
        exclude: ["/a\nb"],
        harness: "claude",
      });
      assertEquals(unsafe.code, "invalid_exclude");
      const tooLong = await client.requestError("start.swampify.kickoff", {
        name: "swampify",
        windowDays: 400,
        harness: "claude",
      });
      assertEquals(tooLong.code, "invalid_request");
      assertEquals(opened, []);
      await assertRejects(() => Deno.stat(workspaceDir(dataDir, "swampify")));
    } finally {
      await client.close();
    }
  });
});

const routableV4 = (() => {
  try {
    return Deno.networkInterfaces().find((i) =>
      i.family === "IPv4" && !i.address.startsWith("127.") &&
      !i.address.startsWith("169.254.")
    )?.address;
  } catch {
    return undefined;
  }
})();

Deno.test("startStartServer: on 0.0.0.0, serves this machine's own names and opens the socket from them, and still refuses every other Host and Origin", async () => {
  const machine = routableV4 ?? "192.0.2.10";
  await withStartServer(
    async ({ handle }) => {
      const port = handle.port;
      const status = (host: string) =>
        rawStatus(port, ["GET /dashboard/start HTTP/1.1", `Host: ${host}`]);
      assertEquals(await status(`${machine}:${port}`), 200);
      assertEquals(await status("devbox"), 200);
      assertEquals(await status(`127.0.0.1:${port}`), 200);
      assertEquals(await status(`[::1]:${port}`), 200);
      assertEquals(await status("evil.example"), 421);
      assertEquals(await status("devbox.evil.example"), 421);
      assertEquals(
        await rawStatus(
          port,
          upgradeHeaders(port, {
            host: `${machine}:${port}`,
            origin: `http://${machine}:${port}`,
            protocol: "bearer." + TOKEN,
          }),
        ),
        101,
      );
      assertEquals(
        await rawStatus(
          port,
          upgradeHeaders(port, {
            host: `${machine}:${port}`,
            origin: "http://evil.example",
            protocol: "bearer." + TOKEN,
          }),
        ),
        403,
      );
      assertEquals(
        await rawStatus(
          port,
          upgradeHeaders(port, {
            host: `${machine}:${port}`,
            origin: `http://${machine}:${port}`,
          }),
        ),
        401,
      );
      assertEquals(await status(`0.0.0.0:${port}`), 421);
      if (routableV4 !== undefined) {
        assertEquals(
          await rawStatus(
            port,
            ["GET /dashboard/start HTTP/1.1", `Host: ${routableV4}:${port}`],
            routableV4,
          ),
          200,
        );
      }
    },
    LONG,
    undefined,
    true,
    {
      listenHost: ListenHost.parse("0.0.0.0"),
      trustedHosts: TrustedHosts.NONE.including(["devbox", machine]),
    },
  );
});

Deno.test({
  name:
    "startStartServer: on one interface address, serves that address and opens the socket from it with no other trusted names",
  ignore: routableV4 === undefined,
  fn: async () => {
    await withStartServerBeside(
      "127.0.0.1",
      { listenHost: ListenHost.parse(routableV4) },
      async ({ handle }) => {
        const port = handle.port;
        const authority = `${routableV4}:${port}`;
        assertEquals(
          await rawStatus(
            port,
            ["GET /dashboard/start HTTP/1.1", `Host: ${authority}`],
            routableV4,
          ),
          200,
        );
        assertEquals(
          await rawStatus(
            port,
            upgradeHeaders(port, {
              host: authority,
              origin: `http://${authority}`,
              protocol: "bearer." + TOKEN,
            }),
            routableV4,
          ),
          101,
        );
      },
      true,
    );
  },
});

Deno.test({
  name:
    "startStartServer: by default listens on loopback only, so the machine's own address is not served",
  ignore: routableV4 === undefined,
  fn: async () => {
    await withStartServerBeside(routableV4!, {}, async ({ handle }) => {
      assertEquals(
        await rawStatus(handle.port, [
          "GET /dashboard/start HTTP/1.1",
          `Host: ${routableV4}:${handle.port}`,
        ]),
        421,
      );
    });
  },
});

Deno.test("startStartServer: an address this machine does not have is a UserError naming it", () => {
  const error = assertThrows(
    () =>
      startStartServer({
        ctx: createLibSwampContext(),
        deps: makeFakes(Deno.cwd()).deps,
        token: TOKEN,
        distDir: Deno.cwd(),
        listenHost: ListenHost.parse("192.0.2.123"),
      }),
    UserError,
  );
  assertStringIncludes(error.message, "192.0.2.123");
  assertStringIncludes(error.message, "--host");
});

/** a Codex session file, where and as Codex writes it */
async function writeCodexSession(
  root: string,
  id: string,
  at: Date,
  cwd: string,
): Promise<void> {
  const pad = (n: number) => String(n).padStart(2, "0");
  const dir = join(
    root,
    String(at.getFullYear()),
    pad(at.getMonth() + 1),
    pad(at.getDate()),
  );
  await Deno.mkdir(dir, { recursive: true });
  const name = `rollout-${pad(at.getHours())}${pad(at.getMinutes())}${
    pad(at.getSeconds())
  }-${id}.jsonl`;
  const header = {
    timestamp: at.toISOString(),
    type: "session_meta",
    payload: { id, timestamp: at.toISOString(), cwd, source: "cli" },
  };
  await Deno.writeTextFile(
    join(dir, name),
    `${JSON.stringify(header)}\n{"type":"event"}\n`,
  );
}

Deno.test("startStartServer: a Codex resume reopens the session the launch started, not a newer one elsewhere", async () => {
  await withStartServer(async ({ handle, fakes, dataDir }) => {
    fakes.onPath.codex = "/usr/local/bin/codex";
    const client = await Client.open(handle.port);
    try {
      await client.request("start.workspace.choose", {
        name: "first-workspace",
      });
      await client.request("start.task.save", { text: "list my pods" });
      await client.request("start.harness.choose", { id: "codex" });
      const launched = await client.request("start.launch", {
        trustConfirmed: true,
      });
      const ws = launched.workspacePath as string;
      const sessions = join(dataDir, "codex-sessions");
      const launchedId = "01a1d2fd-c180-7601-b367-4298b76a0fb0";
      const elsewhere = join(dataDir, "elsewhere");
      await Deno.mkdir(elsewhere);
      await writeCodexSession(
        sessions,
        launchedId,
        new Date("2026-10-03T10:00:03.000Z"),
        ws,
      );
      await writeCodexSession(
        sessions,
        "01a1d2fe-0000-7601-b367-4298b76a0fb1",
        new Date("2026-10-03T11:00:00.000Z"),
        elsewhere,
      );
      await client.request("start.resume");
      assertEquals(fakes.opened[1].args.slice(0, 2), ["resume", launchedId]);
    } finally {
      await client.close();
    }
  });
});

Deno.test("startStartServer: a launch that opens no window reports what it tried in the status", async () => {
  await withStartServer(async ({ handle, fakes }) => {
    fakes.launchOpened = false;
    fakes.failure = {
      tried: [{ terminal: "ptyxis", chosen: "default", result: "not_found" }],
      reason: "container",
    };
    const client = await Client.open(handle.port);
    try {
      await walkToTrust(client);
      const status = await client.request("start.launch", {
        trustConfirmed: true,
      });
      const launch = status.launch as StartStatus["launch"];
      assertEquals(launch?.opened, false);
      assertEquals(launch?.tried, fakes.failure.tried);
      assertEquals(launch?.reason, "container");
      const event = client.frames.find((f) =>
        f.type === "start.launch" && f.event?.kind === "launched"
      );
      assertEquals(event?.event?.tried, fakes.failure.tried);
    } finally {
      await client.close();
    }
  });
});

async function rawResponse(port: number, host: string): Promise<string> {
  const conn = await Deno.connect({ hostname: "127.0.0.1", port });
  try {
    await conn.write(
      new TextEncoder().encode(
        `GET /dashboard/start HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n\r\n`,
      ),
    );
    let text = "";
    const buf = new Uint8Array(4096);
    for (;;) {
      const n = await conn.read(buf);
      if (n === null) break;
      text += new TextDecoder().decode(buf.subarray(0, n));
    }
    return text;
  } finally {
    conn.close();
  }
}

Deno.test("startStartServer: a 421 names the refused host and --trusted-hosts, and warns once per host", async () => {
  const bodies: string[] = [];
  const logs = await captureLogs(() =>
    withStartServer(async ({ handle }) => {
      bodies.push(await rawResponse(handle.port, "Phone.Tail1234.ts.net:443"));
      bodies.push(await rawResponse(handle.port, "phone.tail1234.ts.net"));
      bodies.push(
        await rawResponse(handle.port, `evil{x}<b>.${"a".repeat(300)}`),
      );
    })
  );
  const expected =
    'Misdirected request: swamp start does not answer for host "phone.tail1234.ts.net". To allow it, start swamp start with --trusted-hosts phone.tail1234.ts.net';
  assert(bodies[0].startsWith("HTTP/1.1 421"), bodies[0]);
  assert(bodies[0].endsWith(expected), bodies[0]);
  assert(bodies[1].endsWith(expected), bodies[1]);
  assert(
    bodies[2].endsWith(
      "Misdirected request: swamp start refused a Host header that is not a valid host name.",
    ),
    bodies[2],
  );
  assert(!bodies[2].includes("evil"));
  const warnings = logs.filter((l) => l.text.startsWith("Misdirected request"));
  assertEquals(warnings.map((l) => [l.level, l.text]), [
    ["warning", expected],
    [
      "warning",
      "Misdirected request: swamp start refused a Host header that is not a valid host name.",
    ],
  ]);
});

Deno.test("startStartServer: under swamp dashboard a 421 names swamp dashboard", async () => {
  await withStartServer(
    async ({ handle }) => {
      const response = await rawResponse(handle.port, "proxy.example");
      assert(response.startsWith("HTTP/1.1 421"), response);
      assertStringIncludes(
        response,
        "To allow it, start swamp dashboard with --trusted-hosts proxy.example",
      );
    },
    LONG,
    undefined,
    false,
  );
});

interface SearchRegistry {
  readonly configDir: string;
  readonly dataDir: string;
  readonly repos: string;
  /** source swaps the scan for a test double */
  factory(options?: {
    source?: WorkspaceBehaviorSource;
  }): () => CrossWorkspaceSearchDeps & Disposable;
  factoryCalls: number;
  disposals: number;
}

async function writeFile(path: string, text: string): Promise<void> {
  await Deno.mkdir(dirname(path), { recursive: true });
  await Deno.writeTextFile(path, text);
}

function behaviorYaml(
  name: string,
  extra: { description?: string; tags?: Record<string, string> } = {},
): string {
  const lines = [
    `id: ${crypto.randomUUID()}`,
    `name: ${JSON.stringify(name)}`,
    "version: 1",
  ];
  if (extra.description !== undefined) {
    lines.push(`description: ${JSON.stringify(extra.description)}`);
  }
  if (extra.tags !== undefined) {
    lines.push("tags:");
    for (const [key, value] of Object.entries(extra.tags)) {
      lines.push(`  ${key}: ${JSON.stringify(value)}`);
    }
  }
  return lines.join("\n") + "\n";
}

async function withSearchRegistry(
  fn: (registry: SearchRegistry) => Promise<void>,
): Promise<void> {
  const dir = await Deno.realPath(
    await Deno.makeTempDir({ prefix: "swamp-start-search-" }),
  );
  try {
    const repos = join(dir, "repos");
    const shell = (repo: string, file: string) =>
      join(repos, repo, "models", "command", "shell", file);
    for (const repo of ["infra", "apps"]) {
      await writeFile(join(repos, repo, ".swamp.yaml"), "swampVersion: '1'\n");
    }
    await writeFile(
      shell("infra", "web.yaml"),
      behaviorYaml("web", {
        description: "serves pages",
        tags: { env: "prod" },
      }),
    );
    await writeFile(
      shell("infra", "db.yaml"),
      behaviorYaml("db", { tags: { env: "dev" } }),
    );
    await writeFile(shell("apps", "api.yaml"), behaviorYaml("api"));
    await writeFile(
      shell("apps", "hostile.yaml"),
      behaviorYaml("hostile", {
        description: "<img src=x onerror=alert(1)> [run](javascript:alert(1))",
      }),
    );
    const configDir = join(dir, "config");
    const dataDir = join(dir, "data");
    await new WorkspaceRegistryFileRepository(configDir).update((r) => {
      for (const name of ["infra", "apps", "gone"]) {
        r.register({
          name,
          path: join(repos, name),
          createdAt: "2026-12-01T10:00:00.000Z",
          origin: "imported",
        });
      }
      r.markTrusted(join(repos, "infra"), "2026-12-01T11:00:00.000Z");
    });
    const registry: SearchRegistry = {
      configDir,
      dataDir,
      repos,
      factoryCalls: 0,
      disposals: 0,
      factory: (options = {}) => () => {
        registry.factoryCalls++;
        const real = createCrossWorkspaceSearchDeps({
          configDir,
          dataDir,
          // files a test writes are always within the racy window of a real clock
          indexClock: () => Date.now() + 60_000,
        });
        return {
          ...real,
          ...(options.source ? { source: options.source } : {}),
          [Symbol.dispose]: () => {
            registry.disposals++;
            real[Symbol.dispose]();
          },
        };
      },
    };
    await fn(registry);
  } finally {
    if (Deno.build.os === "windows") {
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(dir, { recursive: true });
    }
  }
}

/** an aborted search stops waiting on a held scan, released or not */
function holdingSource(): {
  source: WorkspaceBehaviorSource;
  held: boolean;
  calls: number;
  release: () => void;
} {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const holder = {
    held: true,
    calls: 0,
    release,
    source: {
      summaries: async (workspace) => {
        holder.calls++;
        if (holder.held) await gate;
        return {
          kind: "scanned",
          workspace,
          summaries: [],
          brokenFiles: 0,
        };
      },
    } as WorkspaceBehaviorSource,
  };
  return holder;
}

function searchReply(payload: unknown): StartBehaviorSearchReply {
  return payload as StartBehaviorSearchReply;
}

Deno.test("startStartServer: start.behaviors.search returns results, scanned and skipped for a temp registry", async () => {
  await withSearchRegistry(async (registry) => {
    await withStartServer(
      async ({ handle }) => {
        const client = await Client.open(handle.port);
        const reply = searchReply(
          await client.request("start.behaviors.search", { query: "" }),
        );
        assertEquals(
          reply.results.map((r) => [r.workspace.name, r.name, r.trusted]),
          [
            ["apps", "api", false],
            ["apps", "hostile", false],
            ["infra", "db", true],
            ["infra", "web", true],
          ],
        );
        const web = reply.results.find((r) => r.name === "web");
        assertEquals(Object.keys(web ?? {}).sort(), [
          "description",
          "id",
          "methodOverrides",
          "name",
          "tags",
          "trusted",
          "type",
          "workspace",
        ]);
        assertEquals(web?.workspace, {
          name: "infra",
          folder: join(registry.repos, "infra"),
        });
        assertEquals(web?.type, "command/shell");
        assertEquals(web?.description, "serves pages");
        assertEquals(web?.tags, { env: "prod" });
        assertEquals(reply.total, 4);
        assertEquals(reply.scanned, [
          { workspace: "apps", brokenFiles: 0, matched: 2 },
          { workspace: "infra", brokenFiles: 0, matched: 2 },
        ]);
        assertEquals(reply.skipped, [{ workspace: "gone", reason: "missing" }]);
        // escaping is the page's job: the server returns the text as written
        assertEquals(
          reply.results.find((r) => r.name === "hostile")?.description,
          "<img src=x onerror=alert(1)> [run](javascript:alert(1))",
        );
        assertEquals(registry.disposals, registry.factoryCalls);
        await client.close();
      },
      LONG,
      undefined,
      undefined,
      { behaviorSearch: registry.factory() },
    );
  });
});

Deno.test("startStartServer: start.behaviors.search narrows by filters and a workspace selection, and refuses an unknown workspace", async () => {
  await withSearchRegistry(async (registry) => {
    await withStartServer(
      async ({ handle }) => {
        const client = await Client.open(handle.port);
        const names = async (payload: unknown) =>
          searchReply(await client.request("start.behaviors.search", payload))
            .results.map((r) => `${r.workspace.name}/${r.name}`);

        assertEquals(await names({ query: "tag:env=prod" }), ["infra/web"]);
        assertEquals(await names({ query: "workspace:apps" }), [
          "apps/api",
          "apps/hostile",
        ]);
        assertEquals(await names({ query: "type:command/shell pages" }), [
          "infra/web",
        ]);
        assertEquals(await names({ query: "", workspaces: ["infra"] }), [
          "infra/db",
          "infra/web",
        ]);

        const unknown = await client.requestError("start.behaviors.search", {
          query: "",
          workspaces: ["nope"],
        });
        assertEquals(unknown.code, "not_found");
        // a failed search does not block the next one on the socket
        assertEquals(await names({ query: "api" }), ["apps/api"]);

        assertEquals(
          (await client.requestError("start.behaviors.search", {
            query: "x".repeat(1025),
          })).code,
          "invalid_request",
        );
        await client.close();
      },
      LONG,
      undefined,
      undefined,
      { behaviorSearch: registry.factory() },
    );
  });
});

Deno.test("startStartServer: start.behaviors.search needs sign-in and a configured search", async () => {
  await withSearchRegistry(async (registry) => {
    await withStartServer(
      async ({ handle, fakes }) => {
        const client = await Client.open(handle.port);
        fakes.signedIn = { kind: "not_signed_in" };
        assertEquals(
          (await client.requestError("start.behaviors.search", { query: "" }))
            .code,
          "not_signed_in",
        );
        assertEquals(registry.factoryCalls, 0);
        await client.close();
      },
      LONG,
      undefined,
      undefined,
      { behaviorSearch: registry.factory() },
    );
  });
  await withStartServer(async ({ handle }) => {
    const client = await Client.open(handle.port);
    assertEquals(
      (await client.requestError("start.behaviors.search", { query: "" }))
        .code,
      "unavailable",
    );
    await client.close();
  });
});

Deno.test("startStartServer: start.behaviors.search is never reached without the start token or without the start page", async () => {
  await withSearchRegistry(async (registry) => {
    await withStartServer(
      async ({ handle }) => {
        const origin = `http://127.0.0.1:${handle.port}`;
        assertEquals(
          await rawStatus(handle.port, upgradeHeaders(handle.port, { origin })),
          401,
        );
      },
      LONG,
      undefined,
      undefined,
      { behaviorSearch: registry.factory() },
    );
    await withStartServer(
      async ({ handle }) => {
        const origin = `http://127.0.0.1:${handle.port}`;
        assertEquals(
          await rawStatus(
            handle.port,
            upgradeHeaders(handle.port, {
              origin,
              protocol: "bearer." + TOKEN,
            }),
          ),
          404,
        );
      },
      LONG,
      undefined,
      false,
      { behaviorSearch: registry.factory() },
    );
    assertEquals(registry.factoryCalls, 0);
  });
});

Deno.test("startStartServer: a newer start.behaviors.search cancels the older one on its socket only", async () => {
  await withSearchRegistry(async (registry) => {
    const holder = holdingSource();
    try {
      await withStartServer(
        async ({ handle }) => {
          const first = await Client.open(handle.port);
          const second = await Client.open(handle.port);
          const heldId = first.send("start.behaviors.search", { query: "" });
          await waitFor(
            () => holder.calls > 0,
            "the held search to reach its scan",
          );

          holder.held = false;
          const other = searchReply(
            await second.request("start.behaviors.search", { query: "" }),
          );
          // the double scans every registered workspace, the missing one too
          assertEquals(other.scanned.length, 3);
          assertEquals(first.frames.some((f) => f.id === heldId), false);

          const newer = first.send("start.behaviors.search", { query: "" });
          const cancelled = await first.frame((f) => f.id === heldId);
          assertEquals(cancelled.type, "error");
          assertEquals(cancelled.error?.code, "cancelled");
          const answered = await first.frame((f) => f.id === newer);
          assertEquals(answered.type, "start.behaviors.search");
          await waitFor(
            () => registry.disposals === registry.factoryCalls,
            "every search to close its index",
          );
          await first.close();
          await second.close();
        },
        LONG,
        undefined,
        undefined,
        { behaviorSearch: registry.factory({ source: holder.source }) },
      );
    } finally {
      holder.release();
    }
  });
});

Deno.test("startStartServer: shutdown ends a running start.behaviors.search and closes its index", async () => {
  await withSearchRegistry(async (registry) => {
    const holder = holdingSource();
    try {
      await withStartServer(
        async ({ handle, shutdown }) => {
          const client = await Client.open(handle.port);
          client.send("start.behaviors.search", { query: "" });
          await waitFor(
            () => holder.calls > 0,
            "the held search to reach its scan",
          );
          await shutdown();
          assertEquals(registry.factoryCalls, 1);
          assertEquals(registry.disposals, 1);
        },
        LONG,
        undefined,
        undefined,
        { behaviorSearch: registry.factory({ source: holder.source }) },
      );
    } finally {
      holder.release();
    }
  });
});

Deno.test("startStartServer: a start.behaviors.search still checking sign-in when shutdown begins never opens the index", async () => {
  await withSearchRegistry(async (registry) => {
    await withStartServer(
      async ({ handle, fakes, shutdown }) => {
        const client = await Client.open(handle.port);
        let release!: () => void;
        fakes.signedInGate = new Promise((resolve) => (release = resolve));
        const before = fakes.signedInChecks;
        client.send("start.behaviors.search", { query: "" });
        await waitFor(
          () => fakes.signedInChecks > before,
          "the search to check sign-in",
        );
        const stopped = shutdown();
        release();
        await stopped;
        assertEquals(registry.factoryCalls, 0);
      },
      LONG,
      undefined,
      undefined,
      { behaviorSearch: registry.factory() },
    );
  });
});

Deno.test("startStartServer: a closed task stays on home and refuses edits until reopened", async () => {
  await withStartServer(async ({ handle }) => {
    const client = await Client.open(handle.port);
    try {
      await client.request("start.workspace.choose", {
        name: "first-workspace",
      });
      const saved = await client.request("start.task.save", {
        text: "list my pods",
      });
      const id = saved.taskId!;
      const closed = await client.request("start.task.close", { id });
      assertEquals(closed.screen, "home");
      assertEquals(closed.taskId, id);
      assert(closed.task?.closedAt);
      assert(closed.tasks?.[0].closedAt);

      // Still at its agent step, yet it opens on home, not its editor.
      await client.request("start.tasks.show");
      const opened = await client.request("start.task.open", { id });
      assertEquals(opened.screen, "home");
      const refused = await client.requestError("start.harness.choose", {
        id: "claude",
      });
      assertEquals(refused.code, "task_closed");

      const reopened = await client.request("start.task.reopen", { id });
      assertEquals(reopened.task?.closedAt, undefined);
      assertEquals(reopened.tasks?.[0].closedAt, null);
      assertEquals(reopened.screen, "home");
      const resumed = await client.request("start.task.open", { id });
      assertEquals(resumed.screen, "agent");
      const chosen = await client.request("start.harness.choose", {
        id: "claude",
      });
      assertEquals(chosen.screen, "trust");
    } finally {
      await client.close();
    }
  });
});
