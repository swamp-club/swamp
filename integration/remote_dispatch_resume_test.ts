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

import { assert, assertEquals, assertRejects } from "@std/assert";
import { join } from "@std/path";
import { waitFor } from "@swamp-club/swamp-testing";
import {
  runWorker,
  type RunWorkerOptions,
  type WorkerStatusEvent,
} from "../src/worker/connect.ts";
import type { WorkerGateway } from "../src/serve/worker_gateway.ts";
import { type CutProxy, startCutProxy } from "./cut_proxy.ts";
import {
  type ConnectionContext,
  handleConnection,
} from "../src/serve/connection.ts";
import {
  closeSession,
  removeConnection,
  setConnectionToken,
  terminateTokenSessions,
} from "../src/serve/handlers/shared.ts";
import {
  forwardCredentialOf,
  rememberForwardCredential,
} from "../src/serve/follower_forwarder.ts";
import { dataPlaneOnFollower } from "../src/serve/follower_http_routes.ts";
import { LeaderLink } from "../src/serve/leader_link.ts";
import { WRITE_SILENT_MS } from "../src/worker/data_plane_client.ts";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import "../src/domain/models/models.ts";
import { IT_DEFINITION_ID, IT_TYPE } from "./remote_execution_test_model.ts";
import {
  type Orchestrator,
  remoteStepRequest,
  startOrchestrator,
  TEST_RUNNER_COMMAND,
} from "./remote_execution_harness.ts";

await initializeLogging({});

interface Fixture {
  orchestrator: Orchestrator;
  gateDir: string;
  events: WorkerStatusEvent[];
  worker: Promise<{ reason: string }>;
  /** reconnects wait here until released */
  holdReconnect: () => () => void;
  request: (
    mode: "gated" | "gated-write-last",
    signal?: AbortSignal,
  ) => ReturnType<typeof remoteStepRequest>;
  starts: () => number;
  open: () => Promise<void>;
}

async function withFixture(
  options: {
    graceWindowMs?: number;
    worker?: Partial<RunWorkerOptions>;
    acceptSocket?: (socket: WebSocket, gateway: WorkerGateway) => void;
    /** a node between the worker and the orchestrator */
    through?: (
      orchestrator: Orchestrator,
    ) => { url: string; close: () => Promise<void> };
  },
  fn: (fixture: Fixture) => Promise<void>,
): Promise<void> {
  const dir = await Deno.makeTempDir({ prefix: "swamp-resume-it-" });
  const gateDir = join(dir, "gate");
  await Deno.mkdir(gateDir);
  const orchestrator = await startOrchestrator(join(dir, "repo"), {
    graceWindowMs: options.graceWindowMs ?? 60_000,
    acceptSocket: options.acceptSocket,
  });
  const node = options.through?.(orchestrator);
  const stop = new AbortController();
  const events: WorkerStatusEvent[] = [];
  let reconnect: Promise<void> = Promise.resolve();
  let letReconnect = () => {};
  const worker = runWorker({
    url: node?.url ?? orchestrator.serverUrl,
    token: await orchestrator.mintToken("it-worker"),
    labels: { tier: "it" },
    swampVersion: "test",
    cacheDir: join(dir, "cache"),
    signal: stop.signal,
    runnerCommand: TEST_RUNNER_COMMAND,
    onStatus: (event) => events.push(event),
    sleep: () => reconnect,
    ...options.worker,
  });
  worker.catch(() => {});
  try {
    await waitFor(
      () => orchestrator.gateway.workers().length === 1,
      "worker enrolled",
    );
    await fn({
      orchestrator,
      gateDir,
      events,
      worker,
      holdReconnect: () => {
        const gate = Promise.withResolvers<void>();
        reconnect = gate.promise;
        letReconnect = () => {
          reconnect = Promise.resolve();
          gate.resolve();
        };
        return letReconnect;
      },
      request: (mode, signal) =>
        remoteStepRequest({
          methodArgs: { echo: "resumed", mode, gateDir },
          signal,
        }),
      starts: () =>
        [...Deno.readDirSync(gateDir)].filter((e) => e.name.startsWith("start"))
          .length,
      open: () => Deno.writeTextFile(join(gateDir, "open"), ""),
    });
  } finally {
    await Deno.writeTextFile(join(gateDir, "open"), "");
    stop.abort();
    letReconnect();
    await worker.catch(() => {});
    await waitFor(
      () =>
        events.filter((e) => e.kind === "dispatch_started").length ===
          events.filter((e) => e.kind === "dispatch_finished").length,
      "runners ended",
      { timeoutMs: 20_000 },
    );
    await node?.close();
    await orchestrator.shutdown();
    orchestrator.gateway.dispose();
    await Deno.remove(dir, { recursive: true }).catch((error: unknown) => {
      if (Deno.build.os !== "windows") throw error;
    });
  }
}

const finished = (events: WorkerStatusEvent[]) =>
  events.filter((e) => e.kind === "dispatch_finished");

function resumeTest(name: string, fn: () => Promise<void>) {
  Deno.test({ name, sanitizeOps: false, sanitizeResources: false, fn });
}

resumeTest(
  "dispatch resume: a step that has written survives two drops and runs once (swamp-club#6420)",
  () =>
    withFixture({}, async (f) => {
      const result = f.orchestrator.dispatchService.executeRemote(
        f.request("gated"),
      );
      result.catch(() => {});
      for (let drop = 1; drop <= 2; drop++) {
        await waitFor(() => f.starts() === 1, "step started");
        f.orchestrator.dropConnections();
        await waitFor(
          () =>
            f.events.filter((e) => e.kind === "enrolled").length === drop + 1,
          "worker reconnected",
        );
      }
      assertEquals(finished(f.events), []);
      await f.open();
      const { outputs, workerName } = await result;
      assertEquals(workerName, "it-worker");
      assertEquals(outputs.map((o) => o.name), ["gated-last"]);
      assertEquals(f.starts(), 1);
      await waitFor(
        () => f.orchestrator.gateway.worker("it-worker")?.status === "idle",
        "worker idle",
      );
    }),
);

for (
  const [name, how, expected] of [
    ["closes every connection", "close", [
      1_000,
      2_000,
      4_000,
      8_000,
      10_000,
      10_000,
      10_000,
    ]],
    ["accepts connections and never answers", "ignore", [1_000, 1_000, 1_000]],
    ["answers 429", "limit", [1_000, 7_000, 7_000, 7_000, 7_000]],
  ] as const
) {
  resumeTest(
    `dispatch resume: a step survives a network that ${name}, its worker retrying within serve's hold`,
    () => {
      let proxy: CutProxy;
      const sleeps: number[] = [];
      return withFixture({
        through: (orchestrator) =>
          proxy = startCutProxy(orchestrator.serverUrl),
        worker: {
          heldConnectTimeoutMs: 100,
          random: () => 0,
          sleep: (ms) => {
            if (sleeps.push(ms) === expected.length) {
              proxy.newConnections = "serve";
            }
            return Promise.resolve();
          },
        },
      }, async (f) => {
        const result = f.orchestrator.dispatchService.executeRemote(
          f.request("gated"),
        );
        result.catch(() => {});
        await waitFor(() => f.starts() === 1, "step started");
        proxy.newConnections = how;
        f.orchestrator.dropConnections();
        await waitFor(
          () => f.events.filter((e) => e.kind === "enrolled").length === 2,
          "worker reconnected",
        );
        assertEquals(sleeps, [...expected]);
        await f.open();
        assertEquals((await result).workerName, "it-worker");
        assertEquals(f.starts(), 1);
      });
    },
  );
}

resumeTest(
  "dispatch resume: a result produced while disconnected is delivered on reconnect",
  () =>
    withFixture({}, async (f) => {
      const result = f.orchestrator.dispatchService.executeRemote(
        f.request("gated-write-last"),
      );
      result.catch(() => {});
      await waitFor(() => f.starts() === 1, "step started");
      const release = f.holdReconnect();
      f.orchestrator.dropConnections();
      await waitFor(
        () => f.events.some((e) => e.kind === "disconnected"),
        "worker dropped",
      );
      await waitFor(
        () => f.orchestrator.gateway.worker("it-worker")?.connected === false,
        "serve saw the drop",
      );
      await f.open();
      await waitFor(
        () => finished(f.events).length === 1,
        "step ended offline",
        {
          timeoutMs: 20_000,
        },
      );
      assertEquals(
        f.orchestrator.gateway.worker("it-worker")?.connected,
        false,
      );
      release();
      assertEquals((await result).outputs.length, 1);
      assertEquals(f.starts(), 1);
    }),
);

resumeTest(
  "dispatch resume: past the grace window a step that wrote fails the run, and its runner is stopped",
  () =>
    withFixture({ graceWindowMs: 200 }, async (f) => {
      const result = f.orchestrator.dispatchService.executeRemote(
        f.request("gated"),
      );
      result.catch(() => {});
      await waitFor(() => f.starts() === 1, "step started");
      const release = f.holdReconnect();
      f.orchestrator.dropConnections();
      await assertRejects(() => result, Error, "write-then-drop");
      release();
      await waitFor(() => finished(f.events).length === 1, "runner stopped", {
        timeoutMs: 20_000,
      });
      assertEquals(f.starts(), 1);
    }),
);

resumeTest(
  "dispatch resume: a credential ended while the step is held loses the step without waiting for the window",
  () =>
    withFixture({}, async (f) => {
      const result = f.orchestrator.dispatchService.executeRemote(
        f.request("gated"),
      );
      result.catch(() => {});
      await waitFor(() => f.starts() === 1, "step started");
      const release = f.holdReconnect();
      f.orchestrator.dropConnections();
      await waitFor(
        () => f.orchestrator.gateway.worker("it-worker")?.connected === false,
        "serve saw the drop",
      );
      f.orchestrator.endHolds();
      release();
      await assertRejects(() => result, Error, "write-then-drop");
    }),
);

resumeTest(
  "dispatch resume: a step cancelled while held stops its runner on reconnect",
  () =>
    withFixture({}, async (f) => {
      const cancel = new AbortController();
      const result = f.orchestrator.dispatchService.executeRemote(
        f.request("gated", cancel.signal),
      );
      result.catch(() => {});
      await waitFor(() => f.starts() === 1, "step started");
      const release = f.holdReconnect();
      f.orchestrator.dropConnections();
      await waitFor(
        () => f.orchestrator.gateway.worker("it-worker")?.connected === false,
        "serve saw the drop",
      );
      cancel.abort();
      await assertRejects(() => result, DOMException, "cancelled");
      release();
      await waitFor(() => finished(f.events).length === 1, "runner stopped", {
        timeoutMs: 20_000,
      });
    }),
);

for (
  const [name, worker, reason] of [
    ["--max-dispatches", { maxDispatches: 1 }, "max-dispatches"],
    ["--idle-timeout", { idleTimeoutMs: 1_500 }, "idle-timeout"],
  ] as const
) {
  resumeTest(
    `dispatch resume: ${name} does not end the worker before a held step's result is delivered`,
    () =>
      withFixture({ worker }, async (f) => {
        const result = f.orchestrator.dispatchService.executeRemote(
          f.request("gated"),
        );
        result.catch(() => {});
        await waitFor(() => f.starts() === 1, "step started");
        f.orchestrator.dropConnections();
        await waitFor(
          () => f.events.filter((e) => e.kind === "enrolled").length === 2,
          "worker reconnected",
        );
        if (reason === "idle-timeout") {
          // an absence cannot be polled for: outlast the timeout that must not fire
          await new Promise((resolve) => setTimeout(resolve, 2_000));
        }
        assertEquals(f.events.filter((e) => e.kind === "draining"), []);
        await f.open();
        assertEquals((await result).outputs.length, 1);
        assertEquals((await f.worker).reason, reason);
      }),
  );
}

resumeTest(
  "dispatch resume: a worker told to stop while disconnected stops its runner at once",
  async () => {
    let drain: (reason: "signal") => void = () => {};
    await withFixture({
      graceWindowMs: 2_000,
      worker: { onDrainAvailable: (trigger) => drain = trigger },
    }, async (f) => {
      const result = f.orchestrator.dispatchService.executeRemote(
        f.request("gated"),
      );
      result.catch(() => {});
      await waitFor(() => f.starts() === 1, "step started");
      const release = f.holdReconnect();
      f.orchestrator.dropConnections();
      await waitFor(
        () => f.events.some((e) => e.kind === "disconnected"),
        "worker dropped",
      );
      await waitFor(
        () => f.orchestrator.gateway.worker("it-worker")?.connected === false,
        "serve saw the drop",
      );
      drain("signal");
      await waitFor(() => finished(f.events).length === 1, "runner stopped", {
        timeoutMs: 20_000,
      });
      release();
      f.orchestrator.endHolds();
      await assertRejects(() => result, Error, "write-then-drop");
    });
  },
);

resumeTest(
  "dispatch resume: a worker leaves a connection that died without closing, and resumes on the next",
  () =>
    withFixture(
      { worker: { pingIntervalMs: 50, pingTimeoutMs: 500 } },
      async (f) => {
        const result = f.orchestrator.dispatchService.executeRemote(
          f.request("gated"),
        );
        result.catch(() => {});
        await waitFor(() => f.starts() === 1, "step started");
        f.orchestrator.deadenConnections();
        await waitFor(
          () => f.events.filter((e) => e.kind === "enrolled").length === 2,
          "worker reconnected",
          { timeoutMs: 20_000 },
        );
        await f.open();
        assertEquals((await result).outputs.length, 1);
        assertEquals(f.starts(), 1);
      },
    ),
);

resumeTest(
  "dispatch resume: steps held together on one worker each keep their own outcome, and a free slot is usable",
  () =>
    withFixture({ worker: { concurrency: 3 } }, async (f) => {
      const step = async (
        name: string,
        signal?: AbortSignal,
        mode = "gated",
      ) => {
        const gateDir = join(f.gateDir, name);
        await Deno.mkdir(gateDir);
        const result = f.orchestrator.dispatchService.executeRemote(
          remoteStepRequest({
            methodArgs: { echo: name, mode, gateDir },
            signal,
          }),
        );
        result.catch(() => {});
        const starts = () =>
          [...Deno.readDirSync(gateDir)]
            .filter((e) => e.name.startsWith("start")).length;
        await waitFor(() => starts() === 1, `${name} started`, {
          timeoutMs: 20_000,
        });
        return {
          result,
          starts,
          open: () => Deno.writeTextFile(join(gateDir, "open"), ""),
        };
      };
      const active = () =>
        f.orchestrator.gateway.worker("it-worker")!.activeDispatchIds.length;
      const cancel = new AbortController();
      const [offline, cancelled, later] = await Promise.all([
        step("offline", undefined, "gated-write-last"),
        step("cancelled", cancel.signal),
        step("later"),
      ]);

      const release = f.holdReconnect();
      f.orchestrator.dropConnections();
      await waitFor(
        () => f.orchestrator.gateway.worker("it-worker")?.connected === false,
        "serve saw the drop",
      );
      assertEquals(active(), 3);
      await offline.open();
      cancel.abort();
      await assertRejects(() => cancelled.result, DOMException, "cancelled");
      await waitFor(() => finished(f.events).length === 1, "one step ended", {
        timeoutMs: 20_000,
      });
      release();

      assertEquals((await offline.result).outputs.length, 1);
      await waitFor(
        () => finished(f.events).length === 2,
        "cancelled stopped",
        {
          timeoutMs: 20_000,
        },
      );
      await waitFor(() => active() === 1, "two slots free");
      const fresh = await step("fresh");
      await fresh.open();
      await later.open();
      assertEquals((await fresh.result).outputs.length, 1);
      assertEquals((await later.result).outputs.length, 1);
      assertEquals(
        [offline, cancelled, later, fresh].map((s) => s.starts()),
        [1, 1, 1, 1],
      );
      await waitFor(() => active() === 0, "worker idle");
    }),
);

const ALICE = { kind: "user", id: "alice" } as const;

/** a leader and a follower, each taking its sockets the way serve does */
function team() {
  const token = `tok-${crypto.randomUUID()}`;
  const bind = (socket: WebSocket) => {
    setConnectionToken(socket, {
      name: token,
      createdAt: "2026-01-01T00:00:00.000Z",
      principalId: "user:alice",
    });
    socket.addEventListener("close", () => removeConnection(socket));
  };
  const clients = new Set<WebSocket>();
  let current: LeaderLink | undefined;
  return {
    clients,
    /** the follower reads a third node named as the leader */
    leaderNamed: (instanceId: string) => current!.leaderNamed(instanceId),
    revoke: () =>
      terminateTokenSessions(token, {
        code: 4003,
        reason: "Session revoked: token revoked",
        cause: "revoked",
        initiatedBy: "test",
      }),
    acceptSocket: (socket: WebSocket, workerGateway: WorkerGateway) => {
      bind(socket);
      handleConnection(
        socket,
        { workerGateway } as unknown as ConnectionContext,
        ALICE,
      );
    },
    through: (
      orchestrator: Orchestrator,
      leaderUrl = orchestrator.serverUrl,
    ) => {
      const leader = {
        instanceId: "leader",
        fence: 1,
        since: "2026-01-01T00:00:00.000Z",
        address: leaderUrl.replace("ws:", "http:"),
      };
      const link = new LeaderLink({ leader: () => leader });
      current = link;
      const ctx = {
        leaderLink: link,
        followerGate: {
          role: "follower",
          leader: () => leader,
          isStale: () => false,
        },
      } as unknown as ConnectionContext;
      const server = Deno.serve(
        { port: 0, hostname: "127.0.0.1", onListen: () => {} },
        async (req) => {
          if (req.headers.get("upgrade") !== "websocket") {
            return await dataPlaneOnFollower(req, link, "127.0.0.1") ??
              new Response("Not found", { status: 404 });
          }
          const credential = forwardCredentialOf(
            req,
            { kind: "none" },
            "127.0.0.1",
          );
          const { socket, response } = Deno.upgradeWebSocket(req);
          clients.add(socket);
          socket.addEventListener("close", () => clients.delete(socket));
          rememberForwardCredential(socket, credential);
          // the follower's own binding is not under test: one process holds
          // both nodes' registries, and a revoke must reach only the leader's
          handleConnection(socket, ctx, ALICE);
          return response;
        },
      );
      return {
        url: `ws://127.0.0.1:${server.addr.port}`,
        close: async () => {
          link.close();
          await server.shutdown();
        },
      };
    },
  };
}

resumeTest(
  "dispatch resume: a worker connected through a follower keeps its step across a drop of either hop and the follower's 8-hour close (swamp-club#6421)",
  () => {
    const nodes = team();
    return withFixture(nodes, async (f) => {
      const result = f.orchestrator.dispatchService.executeRemote(
        f.request("gated"),
      );
      result.catch(() => {});
      await waitFor(() => f.starts() === 1, "step started", {
        timeoutMs: 20_000,
      });
      const closes = [
        () => nodes.clients.forEach((socket) => socket.close()),
        () => f.orchestrator.dropConnections(),
        () =>
          nodes.clients.forEach((socket) =>
            closeSession(socket, 4002, "Session expired after 8 hours")
          ),
      ];
      for (const [i, close] of closes.entries()) {
        close();
        await waitFor(
          () => f.events.filter((e) => e.kind === "enrolled").length === i + 2,
          "worker reconnected",
          { timeoutMs: 20_000 },
        );
      }
      assertEquals(finished(f.events), []);
      await f.open();
      assertEquals((await result).outputs.length, 1);
      assertEquals(f.starts(), 1);
    });
  },
);

resumeTest(
  "dispatch resume: a token revoked on the leader ends a step held for a worker behind a follower",
  () => {
    const nodes = team();
    return withFixture(nodes, async (f) => {
      const result = f.orchestrator.dispatchService.executeRemote(
        f.request("gated"),
      );
      result.catch(() => {});
      await waitFor(() => f.starts() === 1, "step started", {
        timeoutMs: 20_000,
      });
      const release = f.holdReconnect();
      nodes.clients.forEach((socket) => socket.close());
      await waitFor(
        () => f.orchestrator.gateway.worker("it-worker")?.connected === false,
        "leader saw the drop",
      );
      assertEquals(nodes.revoke(), 1);
      release();
      await assertRejects(() => result, Error, "write-then-drop");
      await waitFor(() => finished(f.events).length === 1, "runner stopped", {
        timeoutMs: 20_000,
      });
    });
  },
);

resumeTest(
  "dispatch resume: a step that reads while its worker is disconnected gets its answer after the reconnect",
  () =>
    withFixture({}, async (f) => {
      const result = f.orchestrator.dispatchService.executeRemote(
        f.request("gated"),
      );
      result.catch(() => {});
      await waitFor(() => f.starts() === 1, "step started");
      const release = f.holdReconnect();
      f.orchestrator.dropConnections();
      await waitFor(
        () => f.orchestrator.gateway.worker("it-worker")?.connected === false,
        "serve saw the drop",
      );
      await f.open();
      // long enough for the read to be waiting; a slower one passes too
      await new Promise((resolve) => setTimeout(resolve, 200));
      assertEquals(finished(f.events), []);
      release();
      assertEquals((await result).outputs.length, 1);
      assertEquals(f.starts(), 1);
    }),
);

// pings that find a cut connection only after the step's request is lost in it
const PINGS = { pingIntervalMs: 1_000, pingTimeoutMs: 1_000 };

type GatedOp = "resource" | "delete" | "line" | "finalize" | "upload";

/** cuts the connection under one request of a running step, which must succeed */
async function surviveCut(
  f: Fixture,
  proxy: CutProxy,
  op: GatedOp,
  lost: "request" | "reply",
  cut = () => proxy.cut(lost),
): Promise<void> {
  const result = f.orchestrator.dispatchService.executeRemote(
    remoteStepRequest({
      methodArgs: { echo: "once", mode: "gated-op", op, gateDir: f.gateDir },
    }),
  );
  result.catch(() => {});
  await waitFor(() => f.starts() === 1, "step started", { timeoutMs: 20_000 });
  cut();
  await f.open();
  const { outputs } = await result;
  assert(proxy.lostRequests() > 0, "the step sent nothing into the cut");
  assertEquals(f.starts(), 1);

  const repo = f.orchestrator.repoContext.unifiedDataRepo;
  const versions = (name: string) =>
    repo.listVersions(IT_TYPE, IT_DEFINITION_ID, name);
  if (op === "delete") {
    assertEquals(
      await repo.findByName(IT_TYPE, IT_DEFINITION_ID, "gated-first"),
      null,
    );
    return;
  }
  const name = op === "resource" ? "gated-last" : "gated-log";
  assertEquals(outputs.map((o) => o.name), [name]);
  assertEquals(await versions(name), [1]);
  if (op === "line" || op === "finalize") {
    const content = await repo.getContent(IT_TYPE, IT_DEFINITION_ID, name);
    assertEquals(
      new TextDecoder().decode(content!),
      op === "line" ? "before the gate\nafter the gate\n" : "before the gate\n",
    );
  }
}

function withCut(
  fn: (f: Fixture, proxy: CutProxy) => Promise<void>,
): Promise<void> {
  let proxy: CutProxy;
  return withFixture({
    worker: PINGS,
    through: (orchestrator) => proxy = startCutProxy(orchestrator.serverUrl),
  }, (f) => fn(f, proxy));
}

for (
  const [op, lost] of [
    ["resource", "request"],
    ["resource", "reply"],
    ["delete", "request"],
    ["line", "request"],
    ["line", "reply"],
    ["finalize", "request"],
    ["finalize", "reply"],
    ["upload", "reply"],
  ] as const
) {
  resumeTest(
    `dispatch resume: a ${op} whose ${lost} was lost on a connection that died silently takes effect once, and the step succeeds (swamp-club#6430)`,
    () => withCut((f, proxy) => surviveCut(f, proxy, op, lost)),
  );
}

resumeTest(
  "dispatch resume: a write survives a second silent death that takes its repeat too (swamp-club#6430)",
  () =>
    withCut(async (f, proxy) => {
      const cutRepeat = async () => {
        await waitFor(
          () => proxy.lostRequests() >= 2,
          "the repeat was lost as well",
          { timeoutMs: 20_000 },
        );
        proxy.loseNewRequests = false;
        proxy.cut("reply");
      };
      await Promise.all([
        surviveCut(f, proxy, "resource", "reply", () => {
          proxy.cut("reply");
          proxy.loseNewRequests = true;
        }),
        cutRepeat(),
      ]);
      assertEquals(f.events.filter((e) => e.kind === "enrolled").length, 3);
    }),
);

resumeTest(
  "dispatch resume: a write lost on a follower's own connection to the leader is sent again on a new one (swamp-club#6430)",
  () => {
    const nodes = team();
    let proxy: CutProxy;
    return withFixture({
      worker: PINGS,
      acceptSocket: nodes.acceptSocket,
      through: (orchestrator) => {
        proxy = startCutProxy(orchestrator.serverUrl);
        const follower = nodes.through(orchestrator, proxy.url);
        return {
          url: follower.url,
          close: async () => {
            await proxy.close();
            await follower.close();
          },
        };
      },
    }, (f) => surviveCut(f, proxy, "resource", "request"));
  },
);

for (const op of ["resource", "upload"] as const) {
  resumeTest(
    `dispatch resume: a ${op} whose data connection alone died succeeds while the control connection stays up (swamp-club#6444)`,
    () =>
      withCut(async (f, proxy) => {
        await surviveCut(f, proxy, op, "reply", () => {
          proxy.cut("reply", { keepControlSockets: true });
        });
        assertEquals(f.events.filter((e) => e.kind === "enrolled").length, 1);
      }),
  );
}

resumeTest(
  "dispatch resume: a write a stalled serve answers only after its repeat is saved once, and the step succeeds (swamp-club#6444)",
  () => {
    let proxy: CutProxy;
    // no ping fails in the stall, so only silence can repeat the write
    return withFixture({
      worker: { pingIntervalMs: 600_000 },
      through: (orchestrator) => proxy = startCutProxy(orchestrator.serverUrl),
    }, async (f) => {
      const result = f.orchestrator.dispatchService.executeRemote(
        remoteStepRequest({
          methodArgs: {
            echo: "once",
            mode: "gated-op",
            op: "resource",
            gateDir: f.gateDir,
          },
        }),
      );
      result.catch(() => {});
      await waitFor(() => f.starts() === 1, "step started", {
        timeoutMs: 20_000,
      });
      const before = proxy.dataRequests();
      const release = proxy.holdReplies();
      try {
        await f.open();
        await waitFor(
          () => proxy.dataRequests() >= before + 2,
          "the silent write was sent again",
          { timeoutMs: WRITE_SILENT_MS + 30_000 },
        );
      } finally {
        release();
      }
      assertEquals((await result).outputs.map((o) => o.name), ["gated-last"]);
      assertEquals(f.starts(), 1);
      assertEquals(
        await f.orchestrator.repoContext.unifiedDataRepo.listVersions(
          IT_TYPE,
          IT_DEFINITION_ID,
          "gated-last",
        ),
        [1],
      );
    });
  },
);

resumeTest(
  "dispatch resume: a relayed worker leaves a leader that went silent as soon as a third node leads (swamp-club#6444)",
  () => {
    const nodes = team();
    let proxy: CutProxy;
    return withFixture({
      acceptSocket: nodes.acceptSocket,
      through: (orchestrator) => {
        proxy = startCutProxy(orchestrator.serverUrl);
        const follower = nodes.through(orchestrator, proxy.url);
        return {
          url: follower.url,
          close: async () => {
            await proxy.close();
            await follower.close();
          },
        };
      },
    }, async (f) => {
      const enrolled = () =>
        f.events.filter((e) => e.kind === "enrolled").length;
      await waitFor(() => enrolled() === 1, "enrolled", { timeoutMs: 20_000 });
      proxy.cut("reply");
      nodes.leaderNamed("leader");
      assertEquals(nodes.clients.size, 1);
      const [old] = nodes.clients;
      nodes.leaderNamed("third");
      await waitFor(() => !nodes.clients.has(old), "the old socket ended");
      await waitFor(() => enrolled() === 2, "the worker came back", {
        timeoutMs: 20_000,
      });
    });
  },
);
