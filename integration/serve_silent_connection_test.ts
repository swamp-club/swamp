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
import { AsyncLocalStorage } from "node:async_hooks";
import { waitFor } from "@swamp-club/swamp-testing";
import { z } from "zod";
import "../src/domain/models/models.ts";
import {
  runModelMethodOverServer,
  runWorkflowOverServer,
  type ServerRunOptions,
} from "../src/cli/remote_run.ts";
import { Definition } from "../src/domain/definitions/definition.ts";
import { modelRegistry } from "../src/domain/models/model.ts";
import { ModelType } from "../src/domain/models/model_type.ts";
import { Job } from "../src/domain/workflows/job.ts";
import { Step } from "../src/domain/workflows/step.ts";
import { StepTask } from "../src/domain/workflows/step_task.ts";
import { Workflow } from "../src/domain/workflows/workflow.ts";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import { handleConnection } from "../src/serve/connection.ts";
import type { ActiveRunRegistry } from "../src/serve/active_run_registry.ts";
import { SwampClient, WebSocketTransport } from "../packages/client/client.ts";
import { SwampClientError } from "../packages/client/stream.ts";
import { createServeCtx, withServeRepo } from "./serve_request_harness.ts";
import { type SilentRelay, startSilentRelay } from "./silent_relay.ts";

await initializeLogging({});

// long enough that a busy runner does not look silent before the run is named
const LIVENESS = { pingAfterMs: 50, answerWithinMs: 2_000 };

interface Harness {
  readonly relay: SilentRelay;
  readonly server: string;
  readonly registry: ActiveRunRegistry;
  readonly executions: () => number;
  /** settles once the method runs; it ends when `finish` is called */
  readonly started: Promise<void>;
  finish(): void;
}

async function withHeldRun(fn: (h: Harness) => Promise<void>): Promise<void> {
  const type = ModelType.create(
    `test/held-${crypto.randomUUID().slice(0, 8)}`,
  );
  const started = Promise.withResolvers<void>();
  const held = Promise.withResolvers<void>();
  let executions = 0;
  modelRegistry.register({
    type,
    version: "2026.01.01.1",
    methods: {
      hold: {
        description: "runs until the test lets it end",
        kind: "read",
        arguments: z.object({}),
        execute: async () => {
          executions++;
          started.resolve();
          await held.promise;
          return {};
        },
      },
    },
  });
  try {
    await withServeRepo(async (repo) => {
      const definition = Definition.create({
        name: "held",
        globalArguments: {},
      });
      await repo.repoContext.definitionRepo.save(type, definition);
      await repo.repoContext.workflowRepo.save(Workflow.create({
        name: "held-flow",
        jobs: [
          Job.create({
            name: "main",
            steps: [
              Step.create({
                name: "hold",
                task: StepTask.modelMethod("held", "hold"),
              }),
            ],
          }),
        ],
      }));
      const ctx = createServeCtx(repo, undefined, { detached: true });
      const registry = ctx.activeRunRegistry!;
      // a socket's events run outside the test's async context, and so would
      // read the developer's own config dir
      const inTest = AsyncLocalStorage.snapshot();
      const http = Deno.serve(
        { port: 0, hostname: "127.0.0.1", onListen: () => {} },
        (req) => {
          const { socket, response } = Deno.upgradeWebSocket(req);
          handleConnection(socket, ctx, null);
          const onMessage = socket.onmessage!;
          socket.onmessage = (event) =>
            inTest(() => onMessage.call(socket, event));
          return response;
        },
      );
      const relay = startSilentRelay(http.addr.port);
      try {
        await fn({
          relay,
          server: `ws://127.0.0.1:${relay.port}`,
          registry,
          executions: () => executions,
          started: started.promise,
          finish: () => held.resolve(),
        });
      } finally {
        held.resolve();
        await waitFor(() => registry.size === 0, "every run to end");
        await relay[Symbol.asyncDispose]();
        await http.shutdown();
      }
    });
  } finally {
    modelRegistry.invalidateType(type);
  }
}

/** namedBy: an event the client yields only once it knows the run's id */
const RUNS = {
  "workflow run": {
    namedBy: "started",
    open: (options: ServerRunOptions) =>
      runWorkflowOverServer({
        ...options,
        payload: { workflowIdOrName: "held-flow" },
      }),
  },
  "method run": {
    namedBy: "executing",
    open: (options: ServerRunOptions) =>
      runModelMethodOverServer({
        ...options,
        payload: { modelIdOrName: "held", methodName: "hold" },
      }),
  },
};

async function kindsOf(
  run: AsyncIterable<{ kind: string }>,
  kinds: string[] = [],
): Promise<string[]> {
  for await (const event of run) kinds.push(event.kind);
  return kinds;
}

for (const [name, { namedBy, open }] of Object.entries(RUNS)) {
  Deno.test({
    name:
      `silent connection: a client whose path dies mid-run reattaches and gets the ${name}'s result once`,
    sanitizeOps: false,
    sanitizeResources: false,
    fn: () =>
      withHeldRun(async (h) => {
        const notices: string[] = [];
        const seen: string[] = [];
        const following = kindsOf(
          open({
            server: h.server,
            headers: {},
            liveness: LIVENESS,
            log: (message) => notices.push(message),
          }),
          seen,
        );
        await h.started;
        // the method can begin before the client is told which run it is
        await waitFor(() => seen.includes(namedBy), "the run to be named");
        h.relay.goSilent();
        await waitFor(() => h.relay.accepted() >= 2, "the client to reattach");
        h.finish();
        const kinds = await following;
        assertEquals(kinds.filter((kind) => kind === "completed").length, 1);
        assertEquals(h.executions(), 1);
        assert(notices.some((n) => n.startsWith("Connection dropped")));
      }),
  });

  Deno.test({
    name:
      `silent connection: a client still gets the result of a ${name} that ended before it came back`,
    sanitizeOps: false,
    sanitizeResources: false,
    fn: () =>
      withHeldRun(async (h) => {
        const seen: string[] = [];
        const following = kindsOf(
          open({
            server: h.server,
            headers: {},
            liveness: LIVENESS,
            log: () => {},
            sleep: async () => {
              h.finish();
              await waitFor(() => h.registry.size === 0, "the run to end");
            },
          }),
          seen,
        );
        await h.started;
        await waitFor(() => seen.includes(namedBy), "the run to be named");
        h.relay.goSilent();
        const kinds = await following;
        assertEquals(kinds.filter((kind) => kind === "completed").length, 1);
        assertEquals(h.executions(), 1);
      }),
  });
}

Deno.test({
  name:
    "silent connection: a quiet run on a live path is followed on one connection",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: () =>
    withHeldRun(async (h) => {
      const sent: string[] = [];
      const following = kindsOf(runWorkflowOverServer({
        server: h.server,
        headers: {},
        liveness: { pingAfterMs: 20, answerWithinMs: 30_000 },
        payload: { workflowIdOrName: "held-flow" },
        createSocket: (url) => {
          const socket = new WebSocket(url);
          const send = socket.send.bind(socket);
          socket.send = (data) => {
            sent.push(JSON.parse(String(data)).type);
            send(data);
          };
          return socket;
        },
      }));
      await h.started;
      await waitFor(
        () => sent.filter((type) => type === "connection.ping").length >= 3,
        "three pings, each sent only once the one before was answered",
      );
      h.finish();
      assert((await following).includes("completed"));
      assertEquals(h.relay.accepted(), 1);
    }),
});

Deno.test({
  name:
    "silent connection: the client package rejects what was pending and opens a new connection for the next request",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: () =>
    withHeldRun(async (h) => {
      const client = new SwampClient(
        new WebSocketTransport(h.server, undefined, {
          answerWithinMs: LIVENESS.answerWithinMs,
          liveness: { pingAfterMs: LIVENESS.pingAfterMs },
        }),
      );
      try {
        await client.connect();
        h.relay.goSilent();
        const error = await assertRejects(
          () => client.request("workflow.search", {}),
          SwampClientError,
        );
        assertEquals(error.code, "connection_closed");
        await client.request("workflow.search", {});
        assert(h.relay.accepted() >= 2);
      } finally {
        client.close();
      }
    }),
});
