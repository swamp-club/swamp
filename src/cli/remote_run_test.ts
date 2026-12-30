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

import { z } from "zod";
import {
  assert,
  assertEquals,
  assertInstanceOf,
  assertRejects,
  assertStringIncludes,
  assertThrows,
} from "@std/assert";
import { errorPaths, UserError } from "../domain/errors.ts";
import {
  FOLLOWER_FORWARDED_REQUESTS,
  FOLLOWER_READ_REQUESTS,
  HOST_FOLDER_REQUESTS,
} from "../serve/follower_requests.ts";
import { CONFIRMED_WRITE_REQUESTS } from "../serve/write_confirmation.ts";
import {
  buildErrorJson,
  exitCodeForError,
  renderError,
} from "../presentation/output/error_output.ts";
import { COMMIT_MAY_LAND_CODE } from "../domain/datastore_v3/commit_log_unit_of_work.ts";
import {
  commandTargetOf,
  createSocket,
  createTlsHttpClient,
  DECIDED_ON_SERVE_OPTION_TEXTS,
  DECIDED_ON_SERVE_SERVER_DESCRIPTION,
  DECIDED_ON_SERVE_TOKEN_DESCRIPTION,
  delay,
  describeStatuslessFailure,
  diagnoseTlsMessage,
  formatCommandTarget,
  getEnvCaCerts,
  implicitServeUrl,
  MalformedServerReplyError,
  openServerSubscription,
  probeHandshakeStatus,
  probeServe,
  READ_REQUEST_TYPES,
  readTokenFile,
  remoteGateRefusalUserError,
  requestNewerServerResponse,
  requestServerParts,
  requestServerResponse,
  requireDataModelType,
  requireDecisionReceipts,
  requireDefinitionTags,
  requireGateAttemptCheck,
  requireRunGcWorkflowScope,
  requireSignalScope,
  resetEnvCaCertsForTesting,
  resetImplicitServeRouting,
  resetMarkerServerAddress,
  resetRemoteIndicatorMode,
  resolveCaCertPath,
  resolveServerToken,
  resolveServerTokenFromOptions,
  resolveServeUrl,
  resumeWorkflowOverServer,
  runModelMethodOverServer,
  runWorkflowOverServer,
  SERVER_DESCRIPTION,
  serverReloadCommand,
  ServerResponseError,
  setImplicitServeRouting,
  setMarkerServerAddress,
  setRemoteIndicatorMode,
  TOKEN_DESCRIPTION,
  tokenFileBoundTo,
  toWebSocketUrl,
  withRemoteOptions,
  workspaceSignInGap,
  writeRemoteIndicator,
} from "./remote_run.ts";
import { dirname, join } from "@std/path";
import { Command } from "@cliffy/command";
import { gzipSync } from "node:zlib";
import type { ServerCredential } from "../domain/auth/server_credential.ts";
import type { ServerCredentialRepository } from "../domain/auth/server_credential.ts";
import { withMockedEnv } from "../infrastructure/persistence/path_test_helpers.ts";
import { waitFor, withMockedFetch } from "@swamp-club/swamp-testing";
import { FileServerCredentialRepository } from "../infrastructure/persistence/server_credential_repository.ts";
import { configure, type LogRecord, reset } from "@logtape/logtape";
import {
  resetWithheldTokenFiles,
  serverLoginHint,
} from "../domain/auth/server_login_hint.ts";
import {
  MAX_FORWARDED_LOCK_TOKENS_LENGTH,
  SWAMP_LOCK_HOLDER_TOKENS,
} from "../domain/datastore/lock_holder_marker.ts";

function scriptedServer(
  script: (
    request: { type: string; id: string; payload: Record<string, unknown> },
    reply: (frame: Record<string, unknown>) => void,
    socket: WebSocket,
  ) => void,
): {
  url: string;
  shutdown: () => Promise<void>;
  received: unknown[];
  upgradeUrls: string[];
} {
  const received: unknown[] = [];
  const upgradeUrls: string[] = [];
  const server = Deno.serve(
    { port: 0, hostname: "127.0.0.1", onListen: () => {} },
    (req) => {
      upgradeUrls.push(req.url);
      const { socket, response } = Deno.upgradeWebSocket(req);
      socket.onmessage = (event) => {
        const parsed = JSON.parse(event.data as string);
        received.push(parsed);
        script(
          parsed,
          (frame) => {
            if (socket.readyState === WebSocket.OPEN) {
              socket.send(JSON.stringify(frame));
            }
          },
          socket,
        );
      };
      return response;
    },
  );
  return {
    url: `ws://127.0.0.1:${server.addr.port}`,
    shutdown: () => server.shutdown(),
    received,
    upgradeUrls,
  };
}

Deno.test("resolveCaCertPath: --ca-cert flag takes precedence over SWAMP_CA_CERT", () => {
  assertEquals(
    resolveCaCertPath(
      ["worker", "connect", "--ca-cert", "./flag.pem"],
      "/env/ca.pem",
    ),
    "./flag.pem",
  );
});

Deno.test("resolveCaCertPath: --ca-cert=value flag takes precedence over SWAMP_CA_CERT", () => {
  assertEquals(
    resolveCaCertPath(["--ca-cert=./flag.pem"], "/env/ca.pem"),
    "./flag.pem",
  );
});

Deno.test("resolveCaCertPath: falls back to SWAMP_CA_CERT when the flag is absent", () => {
  assertEquals(
    resolveCaCertPath(["worker", "connect"], "/env/ca.pem"),
    "/env/ca.pem",
  );
});

Deno.test("resolveCaCertPath: uses the flag when SWAMP_CA_CERT is unset", () => {
  assertEquals(
    resolveCaCertPath(["--ca-cert", "./flag.pem"], undefined),
    "./flag.pem",
  );
});

Deno.test("resolveCaCertPath: returns undefined when neither is set", () => {
  assertEquals(resolveCaCertPath(["worker", "connect"], undefined), undefined);
  assertEquals(resolveCaCertPath([], ""), undefined);
});

Deno.test("resolveCaCertPath: an empty flag value falls through to SWAMP_CA_CERT", () => {
  assertEquals(
    resolveCaCertPath(["--ca-cert="], "/env/ca.pem"),
    "/env/ca.pem",
  );
  assertEquals(
    resolveCaCertPath(["--ca-cert", ""], "/env/ca.pem"),
    "/env/ca.pem",
  );
});

Deno.test("resolveCaCertPath: a trailing --ca-cert with no value falls through to SWAMP_CA_CERT", () => {
  assertEquals(
    resolveCaCertPath(["worker", "connect", "--ca-cert"], "/env/ca.pem"),
    "/env/ca.pem",
  );
});

Deno.test("resolveServeUrl: flag value takes precedence over env var", () => {
  withMockedEnv({ SWAMP_SERVE_URL: "wss://env.example.com" }, () => {
    assertEquals(
      resolveServeUrl("wss://flag.example.com"),
      "wss://flag.example.com",
    );
  });
});

Deno.test("resolveServeUrl: falls back to SWAMP_SERVE_URL env var", () => {
  withMockedEnv({ SWAMP_SERVE_URL: "wss://env.example.com" }, () => {
    assertEquals(resolveServeUrl(undefined), "wss://env.example.com");
  });
});

Deno.test("resolveServeUrl: falls back to SWAMP_SERVER_URL when SWAMP_SERVE_URL is not set", () => {
  withMockedEnv({
    SWAMP_SERVE_URL: undefined,
    SWAMP_SERVER_URL: "wss://server-env.example.com",
  }, () => {
    assertEquals(resolveServeUrl(undefined), "wss://server-env.example.com");
  });
});

Deno.test("resolveServeUrl: SWAMP_SERVE_URL takes precedence over SWAMP_SERVER_URL", () => {
  withMockedEnv({
    SWAMP_SERVE_URL: "wss://serve.example.com",
    SWAMP_SERVER_URL: "wss://server.example.com",
  }, () => {
    assertEquals(resolveServeUrl(undefined), "wss://serve.example.com");
  });
});

Deno.test("resolveServeUrl: returns undefined when no flag or env var set", () => {
  withMockedEnv(
    { SWAMP_SERVE_URL: undefined, SWAMP_SERVER_URL: undefined },
    () => {
      assertEquals(resolveServeUrl(undefined), undefined);
    },
  );
});

Deno.test("resolveServeUrl: falls back to markerValue when no flag or env var set", () => {
  withMockedEnv(
    { SWAMP_SERVE_URL: undefined, SWAMP_SERVER_URL: undefined },
    () => {
      assertEquals(
        resolveServeUrl(undefined, "wss://marker.example.com"),
        "wss://marker.example.com",
      );
    },
  );
});

Deno.test("resolveServeUrl: env var takes precedence over markerValue", () => {
  withMockedEnv({
    SWAMP_SERVE_URL: "wss://env.example.com",
    SWAMP_SERVER_URL: undefined,
  }, () => {
    assertEquals(
      resolveServeUrl(undefined, "wss://marker.example.com"),
      "wss://env.example.com",
    );
  });
});

Deno.test("resolveServeUrl: flag takes precedence over markerValue", () => {
  withMockedEnv(
    { SWAMP_SERVE_URL: undefined, SWAMP_SERVER_URL: undefined },
    () => {
      assertEquals(
        resolveServeUrl("wss://flag.example.com", "wss://marker.example.com"),
        "wss://flag.example.com",
      );
    },
  );
});

Deno.test("resolveServeUrl: returns undefined when no flag, env var, or markerValue", () => {
  withMockedEnv(
    { SWAMP_SERVE_URL: undefined, SWAMP_SERVER_URL: undefined },
    () => {
      assertEquals(resolveServeUrl(undefined, undefined), undefined);
    },
  );
});

Deno.test("resolveServeUrl: falls back to cached marker serverAddress", () => {
  try {
    withMockedEnv(
      { SWAMP_SERVE_URL: undefined, SWAMP_SERVER_URL: undefined },
      () => {
        setMarkerServerAddress("wss://cached.example.com");
        assertEquals(resolveServeUrl(undefined), "wss://cached.example.com");
      },
    );
  } finally {
    resetMarkerServerAddress();
  }
});

Deno.test("resolveServeUrl: explicit markerValue takes precedence over cached value", () => {
  try {
    withMockedEnv(
      { SWAMP_SERVE_URL: undefined, SWAMP_SERVER_URL: undefined },
      () => {
        setMarkerServerAddress("wss://cached.example.com");
        assertEquals(
          resolveServeUrl(undefined, "wss://explicit.example.com"),
          "wss://explicit.example.com",
        );
      },
    );
  } finally {
    resetMarkerServerAddress();
  }
});

Deno.test("resolveServeUrl: env var takes precedence over cached marker value", () => {
  try {
    withMockedEnv({
      SWAMP_SERVE_URL: "wss://env.example.com",
      SWAMP_SERVER_URL: undefined,
    }, () => {
      setMarkerServerAddress("wss://cached.example.com");
      assertEquals(resolveServeUrl(undefined), "wss://env.example.com");
    });
  } finally {
    resetMarkerServerAddress();
  }
});

Deno.test("resolveServeUrl: returns undefined when cache is not set and no other source", () => {
  withMockedEnv(
    { SWAMP_SERVE_URL: undefined, SWAMP_SERVER_URL: undefined },
    () => {
      resetMarkerServerAddress();
      assertEquals(resolveServeUrl(undefined), undefined);
    },
  );
});

Deno.test("resetMarkerServerAddress: clears the cached value", () => {
  withMockedEnv(
    { SWAMP_SERVE_URL: undefined, SWAMP_SERVER_URL: undefined },
    () => {
      setMarkerServerAddress("wss://cached.example.com");
      assertEquals(resolveServeUrl(undefined), "wss://cached.example.com");
      resetMarkerServerAddress();
      assertEquals(resolveServeUrl(undefined), undefined);
    },
  );
});

Deno.test("toWebSocketUrl: accepts ws/wss and maps http/https", () => {
  assertEquals(toWebSocketUrl("ws://h:1"), "ws://h:1/");
  assertEquals(toWebSocketUrl("http://h:1"), "ws://h:1/");
  assertEquals(toWebSocketUrl("https://h:1"), "wss://h:1/");
  assertThrows(() => toWebSocketUrl("ftp://h"), UserError);
  assertThrows(() => toWebSocketUrl("not a url"), UserError);
});

Deno.test({
  name:
    "remote run: streams events until the done frame and sends the right payload",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const server = scriptedServer((request, reply) => {
      reply({
        type: "event",
        id: request.id,
        event: { kind: "started", workflowName: "wf" },
      });
      reply({
        type: "event",
        id: request.id,
        event: { kind: "completed", status: "succeeded" },
      });
      reply({ type: "done", id: request.id });
    });
    try {
      const events: string[] = [];
      for await (
        const event of runWorkflowOverServer({
          server: server.url,
          payload: {
            workflowIdOrName: "wf",
            inputs: { env: "prod" },
            lastEvaluated: false,
          },
        })
      ) {
        events.push(event.kind);
      }
      assertEquals(events, ["started", "completed"]);
      const sent = server.received[0] as {
        type: string;
        payload: Record<string, unknown>;
      };
      assertEquals(sent.type, "workflow.run");
      assertEquals(sent.payload.workflowIdOrName, "wf");
      assertEquals(sent.payload.inputs, { env: "prod" });
    } finally {
      await server.shutdown();
    }
  },
});

Deno.test({
  name:
    "remote run: every run request carries the inherited lock list, and none when there is nothing to send",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const server = scriptedServer((request, reply) => {
      reply({ type: "done", id: request.id });
    });
    const options = { server: server.url };
    const sentWith = async (inherited: string | undefined) => {
      server.received.length = 0;
      await withMockedEnv(
        { [SWAMP_LOCK_HOLDER_TOKENS]: inherited },
        async () => {
          for (
            const run of [
              runWorkflowOverServer({
                ...options,
                payload: { workflowIdOrName: "wf" },
              }),
              runModelMethodOverServer({
                ...options,
                payload: { modelIdOrName: "m", methodName: "run" },
              }),
              resumeWorkflowOverServer({
                ...options,
                payload: { workflowIdOrName: "wf" },
              }),
            ]
          ) {
            for await (const _event of run) {
              // Drained to the done frame.
            }
          }
        },
      );
      return Object.fromEntries(
        (server.received as {
          type: string;
          payload: Record<string, unknown>;
        }[]).map((sent) => [sent.type, sent.payload]),
      );
    };
    try {
      const forwarded = await sentWith("100:a+b");
      for (
        const type of ["workflow.run", "model.method.run", "workflow.resume"]
      ) {
        assertEquals(forwarded[type].lockHolderTokens, "100:a+b", type);
      }

      let overLimit = "100:n0";
      for (
        let i = 1;
        overLimit.length <= MAX_FORWARDED_LOCK_TOKENS_LENGTH;
        i++
      ) {
        overLimit += `+n${i}`;
      }
      for (const inherited of [undefined, overLimit]) {
        const sent = await sentWith(inherited);
        assertEquals(Object.keys(sent).length, 3);
        for (const payload of Object.values(sent)) {
          assertEquals("lockHolderTokens" in payload, false);
        }
      }
    } finally {
      await server.shutdown();
    }
  },
});

Deno.test({
  name:
    "remote run: a follower's in-flight refusal of a run's start reports the run may have started (swamp-club#4281)",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const server = scriptedServer((request, reply) => {
      reply({
        type: "error",
        id: request.id,
        error: {
          code: "serve_not_leader",
          message: "The request may already have run",
          details: { inFlight: true },
        },
      });
    });
    try {
      const error = await assertRejects(async () => {
        for await (
          const _ of runModelMethodOverServer({
            server: server.url,
            payload: { modelIdOrName: "m", methodName: "run" },
          })
          // deno-lint-ignore no-empty
        ) {}
      }, UserError);
      const json = buildErrorJson(error);
      assertEquals(json.code, COMMIT_MAY_LAND_CODE);
      assertEquals(json.inFlight, true);
      assertStringIncludes(String(json.error), "may already have run");
    } finally {
      await server.shutdown();
    }
  },
});

Deno.test({
  name: "remote run: an error frame becomes a UserError with the server's code",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const server = scriptedServer((request, reply) => {
      reply({
        type: "error",
        id: request.id,
        error: {
          code: "workflow_execution_failed",
          message: "no such workflow",
        },
      });
    });
    try {
      const error = await assertRejects(async () => {
        for await (
          const _ of runModelMethodOverServer({
            server: server.url,
            payload: { modelIdOrName: "m", methodName: "run" },
          })
          // deno-lint-ignore no-empty
        ) {}
      }, UserError);
      assertStringIncludes(error.message, "workflow_execution_failed");
      assertStringIncludes(error.message, "no such workflow");
    } finally {
      await server.shutdown();
    }
  },
});

Deno.test({
  name: "remote run: premature socket close is a loud failure, not success",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const server = scriptedServer((request, reply, socket) => {
      reply({
        type: "event",
        id: request.id,
        event: { kind: "started", workflowName: "wf" },
      });
      socket.close();
    });
    try {
      const error = await assertRejects(async () => {
        for await (
          const _ of runWorkflowOverServer({
            server: server.url,
            payload: { workflowIdOrName: "wf" },
          })
          // deno-lint-ignore no-empty
        ) {}
      }, UserError);
      assertStringIncludes(error.message, "closed before the run completed");
    } finally {
      await server.shutdown();
    }
  },
});

type Frame = Record<string, unknown>;
interface StopScript {
  /** what serve does with a cancel; `runRequest` is the id of the run request */
  onCancel?: (
    cancel: { id: string; nth: number },
    reply: (frame: Frame) => void,
    runRequest: string,
    socket: WebSocket,
  ) => void;
  onRun?: (
    request: { type: string; id: string; payload: Frame },
    reply: (frame: Frame) => void,
    socket: WebSocket,
  ) => void;
}

const startedEvent = (
  id: string,
  runId = "run-1",
  more: Frame = {},
): Frame => ({
  type: "event",
  id,
  event: { kind: "started", workflowName: "wf", runId, ...more },
});
const cancelledError = (id: string): Frame => ({
  type: "error",
  id,
  error: { code: "cancelled", message: "Operation was cancelled" },
});

/**
 * follows a workflow run on a scripted serve and aborts it, by default at its
 * started event; resolves with how it ended and what serve was sent
 */
async function stopRun(script: StopScript, options: {
  abortWhen?: (event: { kind: string }) => boolean;
  abort?: (controller: AbortController) => void;
  request?: "workflow" | "method" | "resume" | "detach";
  /** short only where nothing confirms, so a slow machine cannot run out of it */
  confirmMs?: number;
  log?: (message: string) => void;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  onController?: (controller: AbortController) => void;
} = {}) {
  let cancels = 0;
  let runRequest = "";
  const server = scriptedServer((request, reply, socket) => {
    if (request.type === "cancel") {
      cancels++;
      script.onCancel?.(
        { id: request.id, nth: cancels },
        reply,
        runRequest,
        socket,
      );
      return;
    }
    runRequest = request.id;
    if (script.onRun) script.onRun(request, reply, socket);
    else reply(startedEvent(request.id));
  });
  const controller = new AbortController();
  options.onController?.(controller);
  const notices: string[] = [];
  const events: string[] = [];
  const common = {
    server: server.url,
    signal: controller.signal,
    stopConfirmMs: options.confirmMs ?? 10_000,
    log: (message: string) => {
      notices.push(message);
      options.log?.(message);
    },
    ...(options.sleep ? { sleep: options.sleep } : {}),
  };
  const kind = options.request ?? "workflow";
  const stream = kind === "method"
    ? runModelMethodOverServer({
      ...common,
      payload: { modelIdOrName: "m", methodName: "go" },
    })
    : kind === "resume"
    ? resumeWorkflowOverServer({
      ...common,
      payload: { workflowIdOrName: "wf", runId: "run-1" },
    })
    : runWorkflowOverServer({
      ...common,
      detach: kind === "detach",
      payload: { workflowIdOrName: "wf" },
    });
  let error: Error | undefined;
  try {
    for await (const event of stream) {
      events.push(event.kind);
      if ((options.abortWhen ?? ((e) => e.kind === "started"))(event)) {
        (options.abort ?? ((c) => c.abort()))(controller);
      }
    }
  } catch (err) {
    error = err as Error;
  } finally {
    await server.shutdown();
  }
  const sent = server.received as { type: string; id: string }[];
  return {
    error,
    events,
    notices,
    runRequest,
    types: sent.map(({ type }) => type),
    cancelIds: sent.filter(({ type }) => type === "cancel").map(({ id }) => id),
  };
}

function stopTest(name: string, fn: () => Promise<void>): void {
  Deno.test({
    name: `remote run stop: ${name}`,
    // the scripted server's sockets close after the test's own
    sanitizeOps: false,
    sanitizeResources: false,
    fn,
  });
}

stopTest(
  "an abort cancels the run by its own id, and ends as cancelled once serve says so",
  async () => {
    const run = await stopRun({
      onCancel: (_cancel, reply, runRequest) =>
        reply(cancelledError(runRequest)),
    });
    assertEquals(run.error?.name, "AbortError");
    assertEquals(run.cancelIds, ["run-1"]);
    assertEquals(run.notices.length, 1);
    assertStringIncludes(run.notices[0], "Stopping run run-1");
    assertStringIncludes(run.notices[0], "Ctrl-C again");
  },
);

stopTest(
  "a method run is cancelled by the id its accepted event names",
  async () => {
    const run = await stopRun({
      onRun: (request, reply) => {
        reply({
          type: "event",
          id: request.id,
          event: { kind: "run.accepted", runId: "run-m" },
        });
        reply({ type: "event", id: request.id, event: { kind: "resolving" } });
      },
      onCancel: (_cancel, reply, runRequest) => {
        reply({
          type: "event",
          id: runRequest,
          event: { kind: "cancelled", run: {} },
        });
        reply({ type: "done", id: runRequest });
      },
    }, { request: "method", abortWhen: (e) => e.kind === "resolving" });
    assertEquals(run.error, undefined);
    assertEquals(run.events, ["resolving", "cancelled"]);
    assertEquals(run.cancelIds, ["run-m"]);
  },
);

stopTest(
  "an abort before the run id is known is sent when it arrives",
  async () => {
    let abort = () => {};
    const run = await stopRun({
      onRun: (request, reply) => {
        abort();
        setTimeout(() => reply(startedEvent(request.id)), 60);
      },
      onCancel: (_cancel, reply, runRequest) =>
        reply(cancelledError(runRequest)),
    }, {
      onController: (c) => abort = () => c.abort(),
      abortWhen: () => false,
    });
    assertEquals(run.error?.name, "AbortError");
    assertEquals(run.types, ["workflow.run", "cancel"]);
    assertEquals(run.cancelIds, ["run-1"]);
    assertStringIncludes(run.notices.join("\n"), "Stopping run run-1");
  },
);

stopTest(
  "a cancel serve ignored is sent again, four times at most, and never under the request id",
  async () => {
    const run = await stopRun({}, { confirmMs: 2_000 });
    assertEquals(run.cancelIds, ["run-1", "run-1", "run-1", "run-1"]);
    assertStringIncludes(run.error!.message, "run run-1");
    assertStringIncludes(run.error!.message, "may still be going");
    assertStringIncludes(
      run.error!.message,
      "swamp workflow cancel --run run-1 --server",
    );
    assertEquals(run.error!.message.includes("was cancelled"), false);
  },
);

stopTest(
  "a cancel sent before serve registered the run works on the next one",
  async () => {
    const run = await stopRun({
      onRun: () => {},
      onCancel: ({ nth }, reply, runRequest) => {
        if (nth === 2) reply(cancelledError(runRequest));
      },
    }, {
      request: "resume",
      onController: (c) => setTimeout(() => c.abort(), 80),
    });
    assertEquals(run.error?.name, "AbortError");
    assertEquals(run.cancelIds, ["run-1", "run-1"]);
  },
);

stopTest(
  "the connection is closed when nothing confirms, which stops the run on a serve from before runs were detached",
  async () => {
    const closed = Promise.withResolvers<void>();
    const run = await stopRun({
      onRun: (request, reply, socket) => {
        socket.onclose = () => closed.resolve();
        reply(startedEvent(request.id));
      },
    }, { confirmMs: 500 });
    await closed.promise;
    assertStringIncludes(run.error!.message, "may still be going");
  },
);

stopTest(
  "a run that takes most of the time to stop is still reported as cancelled",
  async () => {
    const run = await stopRun({
      onCancel: ({ nth }, reply, runRequest) => {
        if (nth === 1) {
          setTimeout(() => reply(cancelledError(runRequest)), 350);
        }
      },
    });
    assertEquals(run.error?.name, "AbortError");
  },
);

stopTest(
  "a run that ends by itself after the cancel shows its own end",
  async () => {
    const completes = await stopRun({
      onCancel: (_cancel, reply, runRequest) => {
        reply({
          type: "event",
          id: runRequest,
          event: { kind: "completed", run: {} },
        });
        reply({ type: "done", id: runRequest });
      },
    });
    assertEquals(completes.error, undefined);
    assertEquals(completes.events, ["started", "completed"]);

    const fails = await stopRun({
      onCancel: (_cancel, reply, runRequest) =>
        reply({
          type: "error",
          id: runRequest,
          error: { code: "workflow_execution_failed", message: "step broke" },
        }),
    });
    assertStringIncludes(fails.error!.message, "step broke");
    assertEquals(fails.error?.name === "AbortError", false);
  },
);

stopTest(
  "a cancel serve says failed is not reported as cancelled",
  async () => {
    const run = await stopRun({
      onCancel: ({ id }, reply) =>
        reply({
          type: "error",
          id,
          error: { code: "run_cancel_failed", message: "no such definition" },
        }),
    });
    assertStringIncludes(run.error!.message, "no such definition");
    assertStringIncludes(run.error!.message, "may still be going");
  },
);

stopTest(
  "a method that was not confirmed stopped names no command that cannot stop it",
  async () => {
    const run = await stopRun({
      onRun: (request, reply) => {
        reply({
          type: "event",
          id: request.id,
          event: { kind: "run.accepted", runId: "run-m" },
        });
        reply({ type: "event", id: request.id, event: { kind: "resolving" } });
      },
    }, {
      request: "method",
      confirmMs: 500,
      abortWhen: (e) => e.kind === "resolving",
    });
    assertStringIncludes(run.error!.message, "run run-m");
    assertStringIncludes(
      run.error!.message,
      "/api/v1/cancel/method-run/run-m",
    );
    assertStringIncludes(
      run.error!.message,
      "swamp run history --server",
    );
    assertStringIncludes(run.error!.message, "POST http://127.0.0.1:");
    assertEquals(run.error!.message.includes("workflow cancel"), false);
  },
);

stopTest("aborting twice sends one cancel and prints one notice", async () => {
  const run = await stopRun({
    onCancel: (_cancel, reply, runRequest) => reply(cancelledError(runRequest)),
  }, {
    abort: (c) => {
      c.abort();
      c.abort();
    },
  });
  assertEquals(run.cancelIds, ["run-1"]);
  assertEquals(run.notices.length, 1);
});

stopTest(
  "a timeout stops the run the same way and says it timed out",
  async () => {
    const run = await stopRun({
      onCancel: (_cancel, reply, runRequest) =>
        reply(cancelledError(runRequest)),
    }, { abort: (c) => c.abort(new DOMException("late", "TimeoutError")) });
    assertEquals(run.cancelIds, ["run-1"]);
    assertStringIncludes(run.notices[0], "Timed out.");
    // no signal has arrived yet, and only the second one ends the client
    assertStringIncludes(run.notices[0], "Press Ctrl-C twice to leave");
  },
);

stopTest("a nested workflow's id is never the one cancelled", async () => {
  const run = await stopRun({
    onRun: (request, reply) => {
      reply(startedEvent(request.id));
      reply(startedEvent(request.id, "child", { parentRunId: "run-1" }));
    },
    onCancel: (_cancel, reply, runRequest) => reply(cancelledError(runRequest)),
  }, { abortWhen: (e) => "parentRunId" in e });
  assertEquals(run.cancelIds, ["run-1"]);
});

/** drops the first connection after the run started; `onAttach` answers the rest */
function droppingServe(
  onAttach: (id: string, reply: (frame: Frame) => void) => void,
): NonNullable<StopScript["onRun"]> {
  return (request, reply, socket) => {
    if (request.type === "run.attach") return onAttach(request.id, reply);
    reply(startedEvent(request.id));
    setTimeout(() => socket.close(), 20);
  };
}

stopTest(
  "an abort while waiting to reconnect reconnects at once and cancels the run",
  async () => {
    let waitCutShort = false;
    let controller: AbortController | undefined;
    const run = await stopRun({
      onRun: droppingServe((id, reply) =>
        reply({ type: "run.attached", id, payload: { runId: "run-1" } })
      ),
      onCancel: (_cancel, reply, runRequest) =>
        reply(cancelledError(runRequest)),
    }, {
      abortWhen: () => false,
      onController: (c) => controller = c,
      sleep: (_ms, signal) => {
        setTimeout(() => controller!.abort(), 20);
        return delay(30_000, signal).catch((reason) => {
          waitCutShort = true;
          throw reason;
        });
      },
    });
    assertEquals(run.types, ["workflow.run", "run.attach", "cancel"]);
    assertEquals(run.cancelIds, ["run-1"]);
    assertEquals(run.error?.name, "AbortError");
    assertEquals(waitCutShort, true);
  },
);

stopTest("an abort after a reconnect cancels the run", async () => {
  const run = await stopRun({
    onRun: droppingServe((id, reply) =>
      reply({ type: "event", id, event: { kind: "job_started" } })
    ),
    onCancel: (_cancel, reply, runRequest) => reply(cancelledError(runRequest)),
  }, {
    abortWhen: (e) => e.kind === "job_started",
    sleep: () => Promise.resolve(),
  });
  assertEquals(run.cancelIds, ["run-1"]);
  assertEquals(run.error?.name, "AbortError");
});

stopTest(
  "a serve that stays away after the abort is reported as not confirmed",
  async () => {
    const run = await stopRun({
      onRun: droppingServe(() => {}),
    }, {
      confirmMs: 500,
      abortWhen: () => false,
      sleep: () => Promise.resolve(),
      onController: (c) => setTimeout(() => c.abort(), 150),
    });
    assertStringIncludes(run.error!.message, "may still be going");
    assertStringIncludes(run.error!.message, "run-1");
  },
);

stopTest(
  "a run serve no longer knows after a reconnect is reported as not confirmed",
  async () => {
    let controller: AbortController | undefined;
    const run = await stopRun({
      onRun: droppingServe((id, reply) =>
        reply({
          type: "error",
          id,
          error: { code: "not_found", message: "No active run" },
        })
      ),
    }, {
      abortWhen: () => false,
      onController: (c) => controller = c,
      sleep: () => {
        controller!.abort();
        return Promise.resolve();
      },
    });
    assertStringIncludes(run.error!.message, "No active run");
    assertStringIncludes(run.error!.message, "Could not confirm");
  },
);

stopTest(
  "a connection lost after the abort and before the id says the run may have started",
  async () => {
    let abort = () => {};
    const run = await stopRun({
      onRun: (_request, _reply, socket) => {
        abort();
        setTimeout(() => socket.close(), 30);
      },
    }, { onController: (c) => abort = () => c.abort() });
    assertStringIncludes(run.error!.message, "may have started");
    assertEquals(run.cancelIds, []);
  },
);

stopTest(
  "a session the server ended after the abort is reported as not confirmed",
  async () => {
    let socketOf: WebSocket | undefined;
    const run = await stopRun({
      onRun: (request, reply, socket) => {
        socketOf = socket;
        reply(startedEvent(request.id));
      },
      onCancel: () => socketOf!.close(4003, "revoked"),
    });
    assertStringIncludes(run.error!.message, "ended this session");
    assertStringIncludes(run.error!.message, "may still be going");
  },
);

stopTest("a dropped connection alone sends no cancel", async () => {
  const run = await stopRun({
    onRun: droppingServe((id, reply) => reply({ type: "done", id })),
  }, { abortWhen: () => false, sleep: () => Promise.resolve() });
  assertEquals(run.error, undefined);
  assertEquals(run.types, ["workflow.run", "run.attach"]);
});

stopTest(
  "aborting a detached run before its id is printed cancels it",
  async () => {
    let abort = () => {};
    const run = await stopRun({
      onRun: (request, reply) => {
        abort();
        setTimeout(() => reply(startedEvent(request.id)), 40);
      },
      onCancel: (_cancel, reply, runRequest) =>
        reply(cancelledError(runRequest)),
    }, {
      request: "detach",
      abortWhen: () => false,
      onController: (c) => abort = () => c.abort(),
    });
    assertEquals(run.cancelIds, ["run-1"]);
    assertEquals(run.error?.name, "AbortError");
  },
);

stopTest(
  "aborting a detached run once it started leaves it going, as its id is printed",
  async () => {
    const run = await stopRun({}, { request: "detach" });
    assertEquals(run.error, undefined);
    assertEquals(run.events, ["started"]);
    assertEquals(run.types, ["workflow.run"]);
    assertEquals(run.notices, []);
  },
);

stopTest(
  "an unconfirmed stop after serve ended a session is not reworded as a failed reconnect",
  async () => {
    const run = await stopRun({
      onRun: (request, reply, socket) => {
        if (request.type === "run.attach") return;
        reply(startedEvent(request.id));
        setTimeout(() => socket.close(4000, "going away"), 10);
      },
    }, {
      abortWhen: () => false,
      confirmMs: 500,
      sleep: () => Promise.resolve(),
      onController: (c) => setTimeout(() => c.abort(), 60),
    });
    assertEquals(run.error!.message.startsWith("Could not confirm"), true);
  },
);

stopTest(
  "a connection that keeps dropping does not add to the cancels",
  async () => {
    const run = await stopRun({
      onRun: (request, reply, socket) => {
        if (request.type === "run.attach") {
          reply({ type: "run.attached", id: request.id, payload: {} });
          setTimeout(() => socket.close(), 10);
        } else reply(startedEvent(request.id));
      },
      onCancel: ({ nth }, _reply, _runRequest, socket) => {
        if (nth === 1) socket.close();
      },
    }, { confirmMs: 1_000, sleep: (ms) => delay(Math.min(ms, 10)) });
    assertEquals(run.types.filter((t) => t === "run.attach").length >= 2, true);
    assertEquals(run.cancelIds.length <= 4, true);
    assertStringIncludes(run.error!.message, "may still be going");
  },
);

stopTest("no run is sent once the command was told to stop", async () => {
  const run = await stopRun({}, { onController: (c) => c.abort() });
  assertEquals(run.error?.name, "AbortError");
  assertEquals(run.types, []);
});

Deno.test({
  name: "remote run: connection refused fails with an actionable error",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const clock = fakeRetryClock();
    const error = await assertRejects(async () => {
      for await (
        const _ of runWorkflowOverServer({
          server: "ws://127.0.0.1:1",
          payload: { workflowIdOrName: "wf" },
          ...clock.options,
          restartRetryBudgetMs: 0,
        })
        // deno-lint-ignore no-empty
      ) {}
    }, UserError);
    assertStringIncludes(error.message, "127.0.0.1:1");
    assertEquals(clock.delays, []);
  },
});

Deno.test({
  name: "requestServerResponse: returns payload from a single response frame",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const server = scriptedServer((request, reply) => {
      reply({
        type: "access.grant.list",
        id: request.id,
        payload: { grants: [{ id: "g1" }] },
      });
    });
    try {
      const result = await requestServerResponse<{ grants: unknown[] }>(
        { server: server.url },
        { type: "access.grant.list" },
      );
      assertEquals(result.grants.length, 1);
    } finally {
      await server.shutdown();
    }
  },
});

Deno.test({
  name:
    "requestServerResponse: opts into compression and decodes a gzip binary frame",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const results = Array.from({ length: 50 }, (_, i) => ({ name: `wf-${i}` }));
    const server = scriptedServer((request, _reply, socket) => {
      const json = JSON.stringify({
        type: "workflow.search",
        id: request.id,
        payload: { data: { results } },
      });
      socket.send(gzipSync(new TextEncoder().encode(json)));
    });
    try {
      const result = await requestServerResponse<
        { data: { results: unknown[] } }
      >(
        { server: server.url },
        { type: "workflow.search" },
      );
      assertEquals(result.data.results, results);
      assertEquals(
        new URL(server.upgradeUrls[0]).searchParams.get("compress"),
        "gzip",
      );
    } finally {
      await server.shutdown();
    }
  },
});

Deno.test({
  name:
    "requestServerResponse: rejects with UserError on an undecodable binary frame",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const server = scriptedServer((_request, _reply, socket) => {
      socket.send(new Uint8Array([1, 2, 3, 4]));
    });
    try {
      await assertRejects(
        () =>
          requestServerResponse(
            { server: server.url },
            { type: "workflow.search" },
          ),
        UserError,
        "Could not decode a compressed response",
      );
    } finally {
      await server.shutdown();
    }
  },
});

Deno.test({
  name: "requestServerResponse: rejects with UserError on server error frame",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const server = scriptedServer((request, reply) => {
      reply({
        type: "error",
        id: request.id,
        error: { code: "test_error", message: "something broke" },
      });
    });
    try {
      await assertRejects(
        () =>
          requestServerResponse(
            { server: server.url },
            { type: "access.reload" },
          ),
        UserError,
        "test_error",
      );
    } finally {
      await server.shutdown();
    }
  },
});

Deno.test({
  name: "requestServerResponse: rejects on timeout",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const server = scriptedServer((_request, _reply) => {
      // Intentionally never reply
    });
    try {
      await assertRejects(
        () =>
          requestServerResponse(
            { server: server.url, timeoutMs: 200 },
            { type: "access.reload" },
          ),
        UserError,
        "timed out",
      );
    } finally {
      await server.shutdown();
    }
  },
});

Deno.test({
  name: "requestServerResponse: rejects on premature socket close",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const server = scriptedServer((_request, _reply, socket) => {
      socket.close();
    });
    try {
      await assertRejects(
        () =>
          requestServerResponse(
            { server: server.url },
            { type: "access.reload" },
          ),
        UserError,
        "closed before",
      );
    } finally {
      await server.shutdown();
    }
  },
});

Deno.test("resolveServerToken: explicit token takes precedence", async () => {
  const result = await resolveServerToken(
    "http://localhost:9090",
    "explicit.token",
  );
  assertEquals(result, "explicit.token");
});

Deno.test("resolveServerToken: falls back to credential repo", async () => {
  const mockRepo: ServerCredentialRepository = {
    get: (url: string): Promise<ServerCredential | null> => {
      if (url.includes("localhost")) {
        return Promise.resolve({
          serverUrl: url,
          tokenName: "stored",
          token: "stored.credential",
          principalId: "user:test",
          obtainedAt: "2026-06-18T00:00:00Z",
        });
      }
      return Promise.resolve(null);
    },
    save: () => Promise.resolve(),
    remove: () => Promise.resolve(),
    list: () => Promise.resolve([]),
  };

  const result = await resolveServerToken(
    "http://localhost:9090",
    undefined,
    mockRepo,
  );
  assertEquals(result, "stored.credential");
});

Deno.test("resolveServerToken: ws URL is resolved by credential repo normalization", async () => {
  const mockRepo: ServerCredentialRepository = {
    get: (url: string): Promise<ServerCredential | null> => {
      if (url === "ws://localhost:9090") {
        return Promise.resolve({
          serverUrl: "http://localhost:9090",
          tokenName: "stored",
          token: "stored.ws-lookup",
          principalId: "user:test",
          obtainedAt: "2026-06-18T00:00:00Z",
        });
      }
      return Promise.resolve(null);
    },
    save: () => Promise.resolve(),
    remove: () => Promise.resolve(),
    list: () => Promise.resolve([]),
  };

  const result = await resolveServerToken(
    "ws://localhost:9090",
    undefined,
    mockRepo,
  );
  assertEquals(result, "stored.ws-lookup");
});

function headerCapturingServer(): {
  url: string;
  shutdown: () => Promise<void>;
  capturedHeaders: () => Headers;
} {
  let captured: Headers = new Headers();
  const server = Deno.serve(
    { port: 0, hostname: "127.0.0.1", onListen: () => {} },
    (req) => {
      captured = new Headers(req.headers);
      const { socket, response } = Deno.upgradeWebSocket(req);
      socket.onmessage = (event) => {
        const parsed = JSON.parse(event.data as string);
        socket.send(
          JSON.stringify({
            type: "done",
            id: parsed.id,
          }),
        );
      };
      return response;
    },
  );
  return {
    url: `ws://127.0.0.1:${server.addr.port}`,
    shutdown: () => server.shutdown(),
    capturedHeaders: () => captured,
  };
}

Deno.test({
  name: "remote run: sends extra headers from options on WebSocket upgrade",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const server = headerCapturingServer();
    try {
      for await (
        const _ of runWorkflowOverServer({
          server: server.url,
          headers: { "X-Tunnel-Token": "secret123", "X-Proxy-Auth": "pass" },
          payload: { workflowIdOrName: "wf" },
        })
        // deno-lint-ignore no-empty
      ) {}
      assertEquals(
        server.capturedHeaders().get("x-tunnel-token"),
        "secret123",
      );
      assertEquals(server.capturedHeaders().get("x-proxy-auth"), "pass");
    } finally {
      await server.shutdown();
    }
  },
});

Deno.test({
  name:
    "requestServerResponse: sends extra headers from options on WebSocket upgrade",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    let captured: Headers = new Headers();
    const server = Deno.serve(
      { port: 0, hostname: "127.0.0.1", onListen: () => {} },
      (req) => {
        captured = new Headers(req.headers);
        const { socket, response } = Deno.upgradeWebSocket(req);
        socket.onmessage = (event) => {
          const parsed = JSON.parse(event.data as string);
          socket.send(JSON.stringify({
            type: "test.response",
            id: parsed.id,
            payload: { ok: true },
          }));
        };
        return response;
      },
    );
    const url = `ws://127.0.0.1:${server.addr.port}`;
    try {
      await requestServerResponse<Record<string, unknown>>(
        { server: url, headers: { "X-Custom": "val" } },
        { type: "test" },
      );
      assertEquals(captured.get("x-custom"), "val");
    } finally {
      await server.shutdown();
    }
  },
});

Deno.test({
  name:
    "remote run: resolves extra headers from SWAMP_SERVE_EXTRA_HEADERS env var",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const server = headerCapturingServer();
    try {
      await withMockedEnv(
        { SWAMP_SERVE_EXTRA_HEADERS: "X-From-Env: envvalue" },
        async () => {
          for await (
            const _ of runWorkflowOverServer({
              server: server.url,
              payload: { workflowIdOrName: "wf" },
            })
            // deno-lint-ignore no-empty
          ) {}
          assertEquals(server.capturedHeaders().get("x-from-env"), "envvalue");
        },
      );
    } finally {
      await server.shutdown();
    }
  },
});

Deno.test({
  name: "remote run: explicit headers option takes precedence over env var",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const server = headerCapturingServer();
    try {
      await withMockedEnv({
        SWAMP_SERVE_EXTRA_HEADERS: "X-Env: should-not-appear",
      }, async () => {
        for await (
          const _ of runWorkflowOverServer({
            server: server.url,
            headers: { "X-Explicit": "wins" },
            payload: { workflowIdOrName: "wf" },
          })
          // deno-lint-ignore no-empty
        ) {}
        assertEquals(server.capturedHeaders().get("x-explicit"), "wins");
        assertEquals(server.capturedHeaders().get("x-env"), null);
      });
    } finally {
      await server.shutdown();
    }
  },
});

Deno.test("resolveServerToken: returns undefined when no credential", async () => {
  const emptyRepo: ServerCredentialRepository = {
    get: () => Promise.resolve(null),
    save: () => Promise.resolve(),
    remove: () => Promise.resolve(),
    list: () => Promise.resolve([]),
  };

  const result = await resolveServerToken(
    "http://unknown:9090",
    undefined,
    emptyRepo,
  );
  assertEquals(result, undefined);
});

Deno.test("readTokenFile: reads token and trims trailing newline", async () => {
  const tmpFile = await Deno.makeTempFile({ prefix: "swamp-token-test-" });
  try {
    await Deno.writeTextFile(tmpFile, "pool.secret-value\n");
    const result = await readTokenFile(tmpFile, "--token-file");
    assertEquals(result, "pool.secret-value");
  } finally {
    await Deno.remove(tmpFile).catch(() => {});
  }
});

Deno.test("readTokenFile: throws UserError for missing file", async () => {
  const err = await assertRejects(
    () => readTokenFile("/tmp/swamp-nonexistent-token-file", "--token-file"),
    UserError,
  );
  assertStringIncludes(err.message, "--token-file file not found");
});

Deno.test("readTokenFile: throws UserError for empty file", async () => {
  const tmpFile = await Deno.makeTempFile({ prefix: "swamp-token-test-" });
  try {
    await Deno.writeTextFile(tmpFile, "");
    const err = await assertRejects(
      () => readTokenFile(tmpFile, "--token-file"),
      UserError,
    );
    assertStringIncludes(err.message, "--token-file file is empty");
  } finally {
    await Deno.remove(tmpFile).catch(() => {});
  }
});

const UNSET_SERVE_URL_ENV: Record<string, string | undefined> = {
  SWAMP_SERVE_URL: undefined,
  SWAMP_SERVER_URL: undefined,
  SWAMP_SERVER_TOKEN: undefined,
};

Deno.test("resolveServerToken: reads token from SWAMP_SERVER_TOKEN_FILE env var", async () => {
  const tmpFile = await Deno.makeTempFile({ prefix: "swamp-token-test-" });
  try {
    await withMockedEnv({
      SWAMP_SERVER_TOKEN_FILE: tmpFile,
      ...UNSET_SERVE_URL_ENV,
    }, async () => {
      await Deno.writeTextFile(tmpFile, "file.token-value\n");
      const emptyRepo: ServerCredentialRepository = {
        get: () => Promise.resolve(null),
        save: () => Promise.resolve(),
        remove: () => Promise.resolve(),
        list: () => Promise.resolve([]),
      };
      const result = await resolveServerToken(
        "http://localhost:9090",
        undefined,
        emptyRepo,
        "http://localhost:9090",
      );
      assertEquals(result, "file.token-value");
    });
  } finally {
    await Deno.remove(tmpFile).catch(() => {});
  }
});

Deno.test("resolveServerToken: explicit token takes precedence over token file env var", async () => {
  const tmpFile = await Deno.makeTempFile({ prefix: "swamp-token-test-" });
  try {
    await withMockedEnv({ SWAMP_SERVER_TOKEN_FILE: tmpFile }, async () => {
      await Deno.writeTextFile(tmpFile, "file.token\n");
      const result = await resolveServerToken(
        "http://localhost:9090",
        "explicit.token",
      );
      assertEquals(result, "explicit.token");
    });
  } finally {
    await Deno.remove(tmpFile).catch(() => {});
  }
});

Deno.test("resolveServerToken: falls back to credential repo when no token file set", async () => {
  await withMockedEnv({ SWAMP_SERVER_TOKEN_FILE: undefined }, async () => {
    const mockRepo: ServerCredentialRepository = {
      get: (): Promise<ServerCredential | null> =>
        Promise.resolve({
          serverUrl: "http://localhost:9090",
          tokenName: "stored",
          token: "stored.credential",
          principalId: "user:test",
          obtainedAt: "2026-06-18T00:00:00Z",
        }),
      save: () => Promise.resolve(),
      remove: () => Promise.resolve(),
      list: () => Promise.resolve([]),
    };
    const result = await resolveServerToken(
      "http://localhost:9090",
      undefined,
      mockRepo,
    );
    assertEquals(result, "stored.credential");
  });
});

Deno.test("resolveServerTokenFromOptions: reads token from options.tokenFile", async () => {
  const tmpFile = await Deno.makeTempFile({ prefix: "swamp-token-test-" });
  try {
    await withMockedEnv({ SWAMP_SERVER_TOKEN_FILE: undefined }, async () => {
      await Deno.writeTextFile(tmpFile, "file.token-value\n");
      const emptyRepo: ServerCredentialRepository = {
        get: () => Promise.resolve(null),
        save: () => Promise.resolve(),
        remove: () => Promise.resolve(),
        list: () => Promise.resolve([]),
      };
      const result = await resolveServerTokenFromOptions(
        "http://localhost:9090",
        { tokenFile: tmpFile },
        emptyRepo,
      );
      assertEquals(result, "file.token-value");
    });
  } finally {
    await Deno.remove(tmpFile).catch(() => {});
  }
});

Deno.test("resolveServerTokenFromOptions: throws when both token and tokenFile provided", async () => {
  const err = await assertRejects(
    () =>
      resolveServerTokenFromOptions(
        "http://localhost:9090",
        { token: "explicit.token", tokenFile: "/some/file" },
      ),
    UserError,
  );
  assertStringIncludes(err.message, "mutually exclusive");
});

Deno.test("resolveServerTokenFromOptions: passes token through when no tokenFile", async () => {
  await withMockedEnv({ SWAMP_SERVER_TOKEN_FILE: undefined }, async () => {
    const result = await resolveServerTokenFromOptions(
      "http://localhost:9090",
      { token: "explicit.token" },
    );
    assertEquals(result, "explicit.token");
  });
});

Deno.test("resolveServerTokenFromOptions: falls back to the token file env var when --server names the address", async () => {
  const tmpFile = await Deno.makeTempFile({ prefix: "swamp-token-test-" });
  try {
    await withMockedEnv({
      SWAMP_SERVER_TOKEN_FILE: tmpFile,
      ...UNSET_SERVE_URL_ENV,
    }, async () => {
      await Deno.writeTextFile(tmpFile, "env-file.token\n");
      const emptyRepo: ServerCredentialRepository = {
        get: () => Promise.resolve(null),
        save: () => Promise.resolve(),
        remove: () => Promise.resolve(),
        list: () => Promise.resolve([]),
      };
      const result = await resolveServerTokenFromOptions(
        "http://localhost:9090",
        { server: "http://localhost:9090" },
        emptyRepo,
      );
      assertEquals(result, "env-file.token");
    });
  } finally {
    await Deno.remove(tmpFile).catch(() => {});
  }
});

Deno.test("tokenFileBoundTo: a mismatched, empty or unparseable address does not bind the token file", () => {
  const key = "http://serve.test:9090";
  assertEquals(tokenFileBoundTo(key, ["http://other.test:9090"]), false);
  assertEquals(
    tokenFileBoundTo(key, [
      "http://serve.test:9091",
      "https://serve.test:9090",
    ]),
    false,
  );
  assertEquals(tokenFileBoundTo(key, [undefined, ""]), false);
  assertEquals(tokenFileBoundTo(key, ["not a url"]), false);
  assertEquals(tokenFileBoundTo(key, []), false);
});

Deno.test("tokenFileBoundTo: either address naming the key binds the token file", () => {
  const key = "http://serve.test:9090";
  assertEquals(tokenFileBoundTo(key, ["ws://SERVE.test:9090/"]), true);
  assertEquals(
    tokenFileBoundTo(key, ["http://other.test:9090", "http://serve.test:9090"]),
    true,
  );
});

const NO_CREDENTIALS: ServerCredentialRepository = {
  get: () => Promise.resolve(null),
  save: () => Promise.resolve(),
  remove: () => Promise.resolve(),
  list: () => Promise.resolve([]),
};

async function withTokenFileEnv(
  token: string,
  env: Record<string, string | undefined>,
  fn: () => Promise<void>,
): Promise<void> {
  const tmpFile = await Deno.makeTempFile({ prefix: "swamp-token-test-" });
  resetWithheldTokenFiles();
  try {
    await Deno.writeTextFile(tmpFile, `${token}\n`);
    await withMockedEnv({
      ...UNSET_SERVE_URL_ENV,
      ...env,
      SWAMP_SERVER_TOKEN_FILE: tmpFile,
    }, fn);
  } finally {
    resetWithheldTokenFiles();
    await Deno.remove(tmpFile).catch(() => {});
  }
}

async function captureRemoteRunWarnings(
  fn: () => Promise<void>,
): Promise<string[]> {
  const captured: LogRecord[] = [];
  await configure({
    sinks: { capture: (record: LogRecord) => captured.push(record) },
    loggers: [
      {
        category: ["swamp", "cli", "remote-run"],
        lowestLevel: "warning",
        sinks: ["capture"],
      },
      { category: ["logtape", "meta"], lowestLevel: "error", sinks: [] },
    ],
    reset: true,
  });
  try {
    await fn();
  } finally {
    await reset();
  }
  return captured.map((r) => r.message.map((p) => String(p)).join(""));
}

async function withServerTokenEnv(
  env: Record<string, string | undefined>,
  fn: () => Promise<void>,
): Promise<void> {
  resetWithheldTokenFiles();
  try {
    await withMockedEnv({
      ...UNSET_SERVE_URL_ENV,
      SWAMP_SERVER_TOKEN_FILE: undefined,
      SWAMP_SERVER_TOKEN: "env.secret",
      ...env,
    }, fn);
  } finally {
    resetWithheldTokenFiles();
  }
}

Deno.test("resolveServerTokenFromOptions: --server, SWAMP_SERVE_URL or SWAMP_SERVER_URL naming the address binds SWAMP_SERVER_TOKEN", async () => {
  const cases: [string, { server?: string }, Record<string, string>][] = [
    ["--server", { server: "wss://SERVE.test:443/" }, {}],
    ["SWAMP_SERVE_URL", {}, { SWAMP_SERVE_URL: "https://serve.test" }],
    ["SWAMP_SERVER_URL", {}, { SWAMP_SERVER_URL: "https://serve.test" }],
  ];
  for (const [label, options, env] of cases) {
    await withServerTokenEnv(env, async () => {
      const warnings = await captureRemoteRunWarnings(async () => {
        assertEquals(
          await resolveServerTokenFromOptions(
            "https://serve.test",
            options,
            NO_CREDENTIALS,
          ),
          "env.secret",
          label,
        );
      });
      assertEquals(warnings, [], label);
    });
  }
});

Deno.test("resolveServerTokenFromOptions: SWAMP_SERVER_TOKEN ranks below --token and a bound token file, above stored credentials", async () => {
  const stored: ServerCredentialRepository = {
    ...NO_CREDENTIALS,
    get: (url: string): Promise<ServerCredential | null> =>
      Promise.resolve({
        serverUrl: url,
        tokenName: "stored",
        token: "stored.credential",
        principalId: "user:test",
        obtainedAt: "2026-06-18T00:00:00Z",
      }),
  };
  await withServerTokenEnv({}, async () => {
    const options = { server: "https://serve.test" };
    assertEquals(
      await resolveServerTokenFromOptions(
        "https://serve.test",
        { ...options, token: "flag.token" },
        stored,
      ),
      "flag.token",
    );
    assertEquals(
      await resolveServerTokenFromOptions(
        "https://serve.test",
        options,
        stored,
      ),
      "env.secret",
    );
  });
  await withTokenFileEnv(
    "file.secret",
    { SWAMP_SERVER_TOKEN: "env.secret" },
    async () => {
      assertEquals(
        await resolveServerTokenFromOptions(
          "https://serve.test",
          { server: "https://serve.test" },
          stored,
        ),
        "file.secret",
      );
    },
  );
});

Deno.test("resolveServerTokenFromOptions: SWAMP_SERVER_URL naming another server keeps SWAMP_SERVER_TOKEN paired with it", async () => {
  await withServerTokenEnv(
    {
      SWAMP_SERVER_URL: "https://paired.test",
      SWAMP_SERVE_URL: "https://serve.test",
    },
    async () => {
      const warnings = await captureRemoteRunWarnings(async () => {
        assertEquals(
          await resolveServerTokenFromOptions(
            "https://serve.test",
            { server: "https://serve.test" },
            NO_CREDENTIALS,
          ),
          undefined,
        );
      });
      assertEquals(warnings.length, 1);
      assertStringIncludes(
        warnings[0],
        "SWAMP_SERVER_TOKEN was not sent to https://serve.test because SWAMP_SERVER_URL pairs it with another server",
      );
      assertEquals(warnings[0].includes("env.secret"), false);
      assertStringIncludes(
        serverLoginHint("https://serve.test"),
        "SWAMP_SERVER_URL pairs it with another server",
      );
    },
  );
});

Deno.test("resolveServerTokenFromOptions: a withheld SWAMP_SERVER_TOKEN suggests unsetting SWAMP_SERVER_URL only when that would send it, and names an invalid one", async () => {
  const cases: [string, Record<string, string>, string][] = [
    [
      ".swamp.yaml only, paired elsewhere",
      { SWAMP_SERVER_URL: "https://paired.test" },
      "because SWAMP_SERVER_URL pairs it with another server; set SWAMP_SERVER_URL to https://marker.test to send it",
    ],
    [
      "invalid, .swamp.yaml only",
      { SWAMP_SERVER_URL: "not a url" },
      "because SWAMP_SERVER_URL is not a valid http(s) or ws(s) URL; set SWAMP_SERVER_URL to https://marker.test to send it",
    ],
    [
      "invalid, SWAMP_SERVE_URL names it",
      {
        SWAMP_SERVER_URL: "not a url",
        SWAMP_SERVE_URL: "https://marker.test",
      },
      "because SWAMP_SERVER_URL is not a valid http(s) or ws(s) URL; set SWAMP_SERVER_URL to https://marker.test or unset it to send it",
    ],
  ];
  for (const [label, env, expected] of cases) {
    await withServerTokenEnv(env, async () => {
      const warnings = await captureRemoteRunWarnings(async () => {
        assertEquals(
          await resolveServerTokenFromOptions(
            "https://marker.test",
            {},
            NO_CREDENTIALS,
          ),
          undefined,
          label,
        );
      });
      assertEquals(warnings.length, 1, label);
      assertStringIncludes(warnings[0], expected, label);
      assertEquals(warnings[0].includes("not a url"), false, label);
    });
  }
});

Deno.test("resolveServerTokenFromOptions: a .swamp.yaml-only address never receives SWAMP_SERVER_TOKEN, and its 401 says why", async () => {
  await withServerTokenEnv({}, async () => {
    const warnings = await captureRemoteRunWarnings(async () => {
      for (let i = 0; i < 2; i++) {
        assertEquals(
          await resolveServerTokenFromOptions(
            "https://marker.test",
            {},
            NO_CREDENTIALS,
          ),
          undefined,
        );
      }
    });
    assertEquals(warnings.length, 1);
    assertStringIncludes(
      warnings[0],
      "SWAMP_SERVER_TOKEN was not sent to https://marker.test because only .swamp.yaml names that address",
    );
    assertStringIncludes(warnings[0], "--server");
    assertEquals(warnings[0].includes("env.secret"), false);
    assertStringIncludes(
      serverLoginHint("https://marker.test"),
      "SWAMP_SERVER_TOKEN was not sent",
    );
  });
});

Deno.test("resolveServerTokenFromOptions: a .swamp.yaml-only address does not receive the token file", async () => {
  await withTokenFileEnv("file.secret", {}, async () => {
    const result = await resolveServerTokenFromOptions(
      "https://marker.test",
      {},
      NO_CREDENTIALS,
    );
    assertEquals(result, undefined);
  });
});

Deno.test("resolveServerTokenFromOptions: a .swamp.yaml-only address falls through to the stored credential", async () => {
  await withTokenFileEnv("file.secret", {}, async () => {
    const repo: ServerCredentialRepository = {
      ...NO_CREDENTIALS,
      get: (url: string): Promise<ServerCredential | null> =>
        Promise.resolve({
          serverUrl: url,
          tokenName: "stored",
          token: "stored.credential",
          principalId: "user:test",
          obtainedAt: "2026-06-18T00:00:00Z",
        }),
    };
    const result = await resolveServerTokenFromOptions(
      "https://marker.test",
      {},
      repo,
    );
    assertEquals(result, "stored.credential");
  });
});

Deno.test("resolveServerTokenFromOptions: --server, SWAMP_SERVE_URL or SWAMP_SERVER_URL naming the address binds the token file", async () => {
  const cases: [string, { server?: string }, Record<string, string>][] = [
    ["--server", { server: "https://serve.test" }, {}],
    ["SWAMP_SERVE_URL", {}, { SWAMP_SERVE_URL: "https://serve.test" }],
    ["SWAMP_SERVER_URL", {}, { SWAMP_SERVER_URL: "https://serve.test" }],
  ];
  for (const [label, options, env] of cases) {
    await withTokenFileEnv("file.secret", env, async () => {
      const result = await resolveServerTokenFromOptions(
        "https://serve.test",
        options,
        NO_CREDENTIALS,
      );
      assertEquals(result, "file.secret", label);
    });
  }
});

Deno.test("resolveServerTokenFromOptions: a ws:// --server binds the token file to its http(s) form", async () => {
  await withTokenFileEnv("file.secret", {}, async () => {
    const result = await resolveServerTokenFromOptions(
      "https://serve.test/",
      { server: "wss://SERVE.test:443" },
      NO_CREDENTIALS,
    );
    assertEquals(result, "file.secret");
  });
});

Deno.test("resolveServerTokenFromOptions: an address naming another server does not bind the token file", async () => {
  const cases: [string, { server?: string }, Record<string, string>][] = [
    ["--server", { server: "https://other.test" }, {}],
    ["SWAMP_SERVE_URL", {}, { SWAMP_SERVE_URL: "https://other.test" }],
    ["SWAMP_SERVER_URL", {}, { SWAMP_SERVER_URL: "https://other.test" }],
  ];
  for (const [label, options, env] of cases) {
    await withTokenFileEnv("file.secret", env, async () => {
      const result = await resolveServerTokenFromOptions(
        "https://marker.test",
        options,
        NO_CREDENTIALS,
      );
      assertEquals(result, undefined, label);
    });
  }
});

Deno.test("resolveServerTokenFromOptions: an unbound token file is never read", async () => {
  const missing = join(
    await Deno.makeTempDir({ prefix: "swamp-token-test-" }),
    "missing",
  );
  try {
    await withMockedEnv({
      ...UNSET_SERVE_URL_ENV,
      SWAMP_SERVER_TOKEN_FILE: missing,
    }, async () => {
      const result = await resolveServerTokenFromOptions(
        "https://marker.test",
        {},
        NO_CREDENTIALS,
      );
      assertEquals(result, undefined);
    });
  } finally {
    await Deno.remove(dirname(missing), { recursive: true }).catch(() => {});
  }
});

Deno.test("resolveServerTokenFromOptions: --token still wins over a bound token file", async () => {
  await withTokenFileEnv("file.secret", {}, async () => {
    const result = await resolveServerTokenFromOptions(
      "https://serve.test",
      { server: "https://serve.test", token: "explicit.token" },
      NO_CREDENTIALS,
    );
    assertEquals(result, "explicit.token");
  });
});

Deno.test("resolveServerTokenFromOptions: an unbound token file warns once, naming the address and not the file", async () => {
  await withTokenFileEnv("file.secret", {}, async () => {
    const path = Deno.env.get("SWAMP_SERVER_TOKEN_FILE")!;
    const warnings = await captureRemoteRunWarnings(async () => {
      await resolveServerTokenFromOptions(
        "wss://marker.test",
        {},
        NO_CREDENTIALS,
      );
      await resolveServerTokenFromOptions(
        "https://marker.test/",
        {},
        NO_CREDENTIALS,
      );
    });
    assertEquals(warnings.length, 1);
    assertStringIncludes(warnings[0], "SWAMP_SERVER_TOKEN_FILE was not sent");
    assertStringIncludes(warnings[0], "https://marker.test");
    assertStringIncludes(warnings[0], "SWAMP_SERVE_URL");
    assertStringIncludes(warnings[0], "--server");
    assertEquals(warnings[0].includes(path), false);
    assertEquals(warnings[0].includes("file.secret"), false);
  });
});

Deno.test("resolveServerTokenFromOptions: a bound or unset token file does not warn", async () => {
  await withTokenFileEnv("file.secret", {}, async () => {
    const warnings = await captureRemoteRunWarnings(async () => {
      await resolveServerTokenFromOptions(
        "https://serve.test",
        { server: "https://serve.test" },
        NO_CREDENTIALS,
      );
    });
    assertEquals(warnings, []);
  });
  await withMockedEnv({
    ...UNSET_SERVE_URL_ENV,
    SWAMP_SERVER_TOKEN_FILE: undefined,
  }, async () => {
    const warnings = await captureRemoteRunWarnings(async () => {
      await resolveServerTokenFromOptions(
        "https://marker.test",
        {},
        NO_CREDENTIALS,
      );
    });
    assertEquals(warnings, []);
  });
});

Deno.test("resolveServerTokenFromOptions: an unbound token file does not warn when a stored credential supplies the token", async () => {
  await withTokenFileEnv("file.secret", {}, async () => {
    const repo: ServerCredentialRepository = {
      ...NO_CREDENTIALS,
      get: (url: string): Promise<ServerCredential | null> =>
        Promise.resolve({
          serverUrl: url,
          tokenName: "stored",
          token: "stored.credential",
          principalId: "user:test",
          obtainedAt: "2026-06-18T00:00:00Z",
        }),
    };
    const warnings = await captureRemoteRunWarnings(async () => {
      assertEquals(
        await resolveServerTokenFromOptions("https://marker.test", {}, repo),
        "stored.credential",
      );
    });
    assertEquals(warnings, []);
  });
});

Deno.test({
  name:
    "remote run: a 401 after the token file was withheld says why before the login hint",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const server = authRejectingServer();
    try {
      await withTokenFileEnv("file.secret", {}, async () => {
        const token = await resolveServerTokenFromOptions(
          server.url,
          {},
          NO_CREDENTIALS,
        );
        assertEquals(token, undefined);
        const error = await assertRejects(async () => {
          for await (
            const _ of runWorkflowOverServer({
              server: server.url,
              token,
              payload: { workflowIdOrName: "wf" },
            })
            // deno-lint-ignore no-empty
          ) {}
        }, UserError);
        assertStringIncludes(
          error.message,
          "SWAMP_SERVER_TOKEN_FILE was not sent",
        );
        assertStringIncludes(error.message, "swamp auth server-login");
      });
    } finally {
      await server.shutdown();
    }
  },
});

function unreachableRepo(): ServerCredentialRepository {
  return {
    get: () => Promise.reject(new Error("credential repo must not be read")),
    save: () => Promise.resolve(),
    remove: () => Promise.resolve(),
    list: () => Promise.resolve([]),
  };
}

Deno.test("resolveServerToken: an unsupported scheme throws UserError before the credential lookup", async () => {
  const error = await assertRejects(
    () =>
      resolveServerToken(
        "ftp://127.0.0.1:59999/",
        undefined,
        unreachableRepo(),
      ),
    UserError,
  );
  assertStringIncludes(
    error.message,
    "Invalid --server URL 'ftp://127.0.0.1:59999'",
  );
});

Deno.test("resolveServerToken: an unparseable URL throws UserError without echoing it", async () => {
  const error = await assertRejects(
    () => resolveServerToken("not a url s3cret", undefined, unreachableRepo()),
    UserError,
  );
  assertStringIncludes(error.message, "Invalid --server URL —");
  assertEquals(error.message.includes("s3cret"), false);
});

Deno.test("resolveServerToken: an unsupported scheme throws UserError even with an explicit token", async () => {
  await assertRejects(
    () =>
      resolveServerToken(
        "ftp://127.0.0.1:59999/",
        "explicit.token",
        unreachableRepo(),
      ),
    UserError,
  );
});

Deno.test("resolveServerToken: the invalid-URL error hides credentials", async () => {
  const error = await assertRejects(
    () =>
      resolveServerToken(
        "ftp://alice:hunter2@h:2121/?token=abc.s3cret",
        undefined,
        unreachableRepo(),
      ),
    UserError,
  );
  assertStringIncludes(error.message, "'ftp://h:2121'");
  for (const secret of ["alice", "hunter2", "s3cret"]) {
    assertEquals(error.message.includes(secret), false, secret);
  }
});

Deno.test("resolveServerTokenFromOptions: an unsupported scheme throws UserError", async () => {
  await assertRejects(
    () =>
      resolveServerTokenFromOptions(
        "ftp://127.0.0.1:59999/",
        {},
        unreachableRepo(),
      ),
    UserError,
  );
});

function authRejectingServer(
  opts?: { healthBody?: unknown; healthStatus?: number },
): {
  url: string;
  shutdown: () => Promise<void>;
} {
  const server = Deno.serve(
    { port: 0, hostname: "127.0.0.1", onListen: () => {} },
    (req) => {
      if (req.headers.get("upgrade") === "websocket") {
        return new Response("Unauthorized", { status: 401 });
      }
      const url = new URL(req.url);
      if (url.pathname === "/health" || url.pathname === "/") {
        return Response.json(
          opts?.healthBody ?? { status: "ok" },
          { status: opts?.healthStatus ?? 200 },
        );
      }
      return new Response("Not found", { status: 404 });
    },
  );
  return {
    url: `ws://127.0.0.1:${server.addr.port}`,
    shutdown: () => server.shutdown(),
  };
}

/**
 * upgrades WebSockets only for Authorization: Bearer good and answers 401
 * otherwise; /health answers ok, so an implementation that guesses from a
 * healthy probe is caught
 */
function tokenCheckingServer(): {
  url: string;
  shutdown: () => Promise<void>;
} {
  const server = Deno.serve(
    { port: 0, hostname: "127.0.0.1", onListen: () => {} },
    (req) => {
      if (req.headers.get("upgrade") !== "websocket") {
        return Response.json({ status: "ok" });
      }
      if (req.headers.get("authorization") !== "Bearer good") {
        return new Response("Unauthorized", { status: 401 });
      }
      const { socket, response } = Deno.upgradeWebSocket(req);
      socket.onopen = () => socket.close();
      return response;
    },
  );
  return {
    url: `ws://127.0.0.1:${server.addr.port}`,
    shutdown: () => server.shutdown(),
  };
}

Deno.test({
  name:
    "probeHandshakeStatus: never sends the caller's token, so a valid one is still answered 401",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const server = tokenCheckingServer();
    try {
      assertEquals(await probeHandshakeStatus(server.url), 401);
      assertEquals(
        await probeHandshakeStatus(server.url, {
          Authorization: "Bearer good",
        }),
        401,
      );
      assertEquals(
        await probeHandshakeStatus(server.url, {
          authorization: "Bearer good",
        }),
        401,
      );
    } finally {
      await server.shutdown();
    }
  },
});

Deno.test({
  name: "probeHandshakeStatus: sends the caller's other headers",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const server = Deno.serve(
      { port: 0, hostname: "127.0.0.1", onListen: () => {} },
      (req) =>
        new Response(null, {
          status: req.headers.get("x-tunnel") === "yes" ? 418 : 400,
        }),
    );
    try {
      assertEquals(
        await probeHandshakeStatus(`ws://127.0.0.1:${server.addr.port}`, {
          "x-tunnel": "yes",
        }),
        418,
      );
    } finally {
      await server.shutdown();
    }
  },
});

Deno.test({
  name:
    "probeHandshakeStatus: does not follow a redirect, so pass-through headers stay with the server",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    let elsewhereHit = false;
    const elsewhere = Deno.serve(
      { port: 0, hostname: "127.0.0.1", onListen: () => {} },
      () => {
        elsewhereHit = true;
        return new Response(null, { status: 401 });
      },
    );
    const server = Deno.serve(
      { port: 0, hostname: "127.0.0.1", onListen: () => {} },
      () =>
        new Response(null, {
          status: 302,
          headers: {
            Location: `http://127.0.0.1:${elsewhere.addr.port}/login`,
          },
        }),
    );
    try {
      assertEquals(
        await probeHandshakeStatus(`ws://127.0.0.1:${server.addr.port}`, {
          "CF-Access-Client-Secret": "secret",
        }),
        302,
      );
      assertEquals(elsewhereHit, false);
    } finally {
      await server.shutdown();
      await elsewhere.shutdown();
    }
  },
});

Deno.test("describeStatuslessFailure: classifies from what the tokenless probe got", () => {
  const ws = "ws://serve.test/";
  const wss = "wss://serve.test/";
  const original = "Could not connect to wss://serve.test/: stream error";
  const auth = (url: string) =>
    `Authentication failed — run: swamp auth server-login --server ${url}`;
  const cases: Array<
    [string, string, number | undefined, boolean, string]
  > = [
    ["no answer", wss, undefined, true, original],
    ["429", wss, 429, true, "Rate-limited by server — try again later"],
    [
      "503",
      wss,
      503,
      false,
      `Server error (HTTP 503) while connecting to ${wss} — check the server log for the cause`,
    ],
    ["401, no token sent", wss, 401, false, auth(wss)],
    ["403, no token sent", ws, 403, false, auth(ws)],
    ["401, token sent over wss", wss, 401, true, `${auth(wss)} (${original})`],
    ["401, token sent over ws", ws, 401, true, original],
    ["101 (no auth required)", wss, 101, true, original],
    [
      "302 redirect without a Location",
      wss,
      302,
      true,
      "wss://serve.test answered with a redirect (HTTP 302) that names no usable target; swamp does not follow redirects, so point --server at the address that serves swamp directly",
    ],
    ["404", ws, 404, false, original],
  ];
  for (const [label, url, status, sentToken, expected] of cases) {
    assertEquals(
      describeStatuslessFailure(url, original, status, sentToken),
      expected,
      label,
    );
  }
});

Deno.test("describeStatuslessFailure: a token sent over wss whose HTTP/2 retry failed is reported as refused", () => {
  const ws = "ws://serve.test/";
  const wss = "wss://serve.test/";
  const auth = (url: string) =>
    `Authentication failed — run: swamp auth server-login --server ${url}`;
  const refused =
    `Authentication failed — the server likely refused the token sent to ${wss}; check the token, or run: swamp auth server-login --server ${wss}`;
  for (const retryError of [NO_APPLICATION_PROTOCOL, HTTP2_STREAM_ERROR]) {
    const original = `Could not connect to ${wss}: ${retryError}`;
    const cases: Array<
      [string, string, number | undefined, boolean, string]
    > = [
      ["401, token sent over wss", wss, 401, true, refused],
      ["403, token sent over wss", wss, 403, true, refused],
      ["401, no token sent", wss, 401, false, auth(wss)],
      ["401, token sent over ws", ws, 401, true, original],
      [
        "429, token sent over wss",
        wss,
        429,
        true,
        "Rate-limited by server — try again later",
      ],
      [
        "500, token sent over wss",
        wss,
        500,
        true,
        `Server error (HTTP 500) while connecting to ${wss} — check the server log for the cause`,
      ],
      ["no answer, token sent over wss", wss, undefined, true, original],
    ];
    for (const [label, url, status, sentToken, expected] of cases) {
      const shown = describeStatuslessFailure(url, original, status, sentToken);
      assertEquals(shown, expected, `${retryError}: ${label}`);
      if (expected === refused) {
        assertEquals(shown.includes(retryError), false, label);
      }
    }
  }
  const other = `Could not connect to ${wss}: connection reset by peer`;
  assertEquals(
    describeStatuslessFailure(wss, other, 401, true),
    `${auth(wss)} (${other})`,
  );
});

Deno.test({
  name: "probeHandshakeStatus: returns undefined for an unreachable server",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    assertEquals(await probeHandshakeStatus("ws://127.0.0.1:1"), undefined);
  },
});

Deno.test({
  name:
    "probeServe: tells a restarting serve, one that answered and one out of reach apart",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    assertEquals(
      await probeServe(`ws://127.0.0.1:${REFUSED_PORT}`),
      { state: "restarting" },
    );
    for (
      const [status, headers, expected] of [
        [503, {}, { state: "restarting" }],
        [401, {}, { state: "answered" }],
        [404, {}, { state: "answered" }],
        [429, {}, { state: "limited" }],
        [429, { "retry-after": "7" }, {
          state: "limited",
          retryAfterMs: 7_000,
        }],
      ] as const
    ) {
      const server = Deno.serve(
        { port: 0, hostname: "127.0.0.1", onListen: () => {} },
        () => new Response(null, { status, headers }),
      );
      try {
        assertEquals(
          await probeServe(`ws://127.0.0.1:${server.addr.port}`),
          expected,
          String(status),
        );
      } finally {
        await server.shutdown();
      }
    }
    const resets = Deno.listen({ hostname: "127.0.0.1", port: 0 });
    const accepting = (async () => {
      for await (const conn of resets) conn.close();
    })();
    try {
      assertEquals(
        await probeServe(`ws://127.0.0.1:${resets.addr.port}`),
        { state: "unreachable" },
      );
    } finally {
      resets.close();
      await accepting;
    }
  },
});

Deno.test({
  name:
    "remote run: auth rejection shows authentication error when server is healthy",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const server = authRejectingServer();
    try {
      const error = await assertRejects(async () => {
        for await (
          const _ of runWorkflowOverServer({
            server: server.url,
            payload: { workflowIdOrName: "wf" },
          })
          // deno-lint-ignore no-empty
        ) {}
      }, UserError);
      assertStringIncludes(error.message, "Authentication failed");
      assertStringIncludes(error.message, "swamp auth server-login");
    } finally {
      await server.shutdown();
    }
  },
});

Deno.test({
  name:
    "requestServerResponse: auth rejection shows authentication error when server is healthy",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const server = authRejectingServer();
    try {
      const error = await assertRejects(
        () =>
          requestServerResponse(
            { server: server.url },
            { type: "access.grant.list" },
          ),
        UserError,
      );
      assertStringIncludes(error.message, "Authentication failed");
      assertStringIncludes(error.message, "swamp auth server-login");
    } finally {
      await server.shutdown();
    }
  },
});

Deno.test({
  name:
    "remote run: connection refused preserves original error when server is unreachable",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const error = await assertRejects(async () => {
      for await (
        const _ of runWorkflowOverServer({
          server: "ws://127.0.0.1:1",
          payload: { workflowIdOrName: "wf" },
          restartRetryBudgetMs: 0,
        })
        // deno-lint-ignore no-empty
      ) {}
    }, UserError);
    assertStringIncludes(error.message, "Could not connect to");
  },
});

/**
 * /health answers ok but every WebSocket upgrade is dropped without a response:
 * a transient failure with no HTTP status, which the handshake probe cannot get
 * either
 */
function connectionDroppingServer(): {
  url: string;
  shutdown: () => Promise<void>;
} {
  const listener = Deno.listen({ port: 0, hostname: "127.0.0.1" });
  const accepting = (async () => {
    for await (const conn of listener) {
      // Read the whole request head — the headers may span several reads.
      let head = "";
      const buf = new Uint8Array(4096);
      while (!head.includes("\r\n\r\n")) {
        const n = await conn.read(buf).catch(() => null);
        if (n === null) break;
        head += new TextDecoder().decode(buf.subarray(0, n));
      }
      if (!/upgrade: websocket/i.test(head)) {
        const body = JSON.stringify({ status: "ok" });
        await conn.write(
          new TextEncoder().encode(
            `HTTP/1.1 200 OK\r\ncontent-type: application/json\r\n` +
              `content-length: ${body.length}\r\nconnection: close\r\n\r\n${body}`,
          ),
        ).catch(() => {});
      }
      try {
        conn.close();
      } catch { /* already closed */ }
    }
  })();
  return {
    url: `ws://127.0.0.1:${(listener.addr as Deno.NetAddr).port}`,
    shutdown: async () => {
      listener.close();
      await accepting.catch(() => {});
    },
  };
}

Deno.test({
  name:
    "remote run: a dropped connection to a healthy server keeps the original error, not an auth failure",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const server = connectionDroppingServer();
    try {
      const error = await assertRejects(async () => {
        for await (
          const _ of runWorkflowOverServer({
            server: server.url,
            payload: { workflowIdOrName: "wf" },
            restartRetryBudgetMs: 0,
          })
          // deno-lint-ignore no-empty
        ) {}
      }, UserError);
      assertStringIncludes(error.message, "Could not connect to");
      assertEquals(error.message.includes("Authentication failed"), false);
      assertEquals(error.message.includes("swamp auth server-login"), false);
    } finally {
      await server.shutdown();
    }
  },
});

Deno.test({
  name:
    "requestServerResponse: a dropped connection to a healthy server keeps the original error, not an auth failure",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const server = connectionDroppingServer();
    try {
      const error = await assertRejects(
        () =>
          requestServerResponse(
            { server: server.url },
            { type: "access.grant.list" },
          ),
        UserError,
      );
      assertStringIncludes(error.message, "Could not connect to");
      assertEquals(error.message.includes("Authentication failed"), false);
      assertEquals(error.message.includes("swamp auth server-login"), false);
    } finally {
      await server.shutdown();
    }
  },
});

/**
 * fails before opening with no HTTP status, the way Deno reports a handshake
 * rejected over HTTP/2
 */
function opaquelyFailingSocket(message: string): () => WebSocket {
  return () => {
    const socket = {
      binaryType: "blob",
      readyState: WebSocket.CONNECTING,
      onmessage: null,
      onopen: null,
      onerror: null as ((event: Event) => void) | null,
      onclose: null as ((event: CloseEvent) => void) | null,
      send() {},
      close() {},
    };
    setTimeout(() => {
      socket.onerror?.(new ErrorEvent("error", { message }));
      socket.onclose?.(new CloseEvent("close", { code: 1006 }));
    }, 0);
    return socket as unknown as WebSocket;
  };
}

const HTTP2_STREAM_ERROR =
  "NetworkError: failed to connect to WebSocket: stream error received: unspecific protocol error detected";

/** a proxy that serves only HTTP/1.1 refusing Deno's h2-only retry */
const NO_APPLICATION_PROTOCOL =
  "NetworkError: failed to connect to WebSocket: received fatal alert: NoApplicationProtocol";

Deno.test({
  name:
    "remote run: a tokenless handshake rejected without a status is classified from the probe's 401",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const server = tokenCheckingServer();
    try {
      const error = await assertRejects(async () => {
        for await (
          const _ of runWorkflowOverServer({
            server: server.url,
            payload: { workflowIdOrName: "wf" },
            createSocket: opaquelyFailingSocket(HTTP2_STREAM_ERROR),
          })
          // deno-lint-ignore no-empty
        ) {}
      }, UserError);
      assertEquals(
        error.message,
        `Authentication failed — run: swamp auth server-login --server ${server.url}/`,
      );
    } finally {
      await server.shutdown();
    }
  },
});

Deno.test({
  name:
    "requestServerResponse: a tokenless handshake rejected without a status is classified from the probe's 401",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const server = tokenCheckingServer();
    try {
      const error = await assertRejects(
        () =>
          requestServerResponse(
            {
              server: server.url,
              createSocket: opaquelyFailingSocket(HTTP2_STREAM_ERROR),
            },
            { type: "access.grant.list" },
          ),
        UserError,
      );
      assertEquals(
        error.message,
        `Authentication failed — run: swamp auth server-login --server ${server.url}/`,
      );
    } finally {
      await server.shutdown();
    }
  },
});

Deno.test({
  name:
    "requestServerResponse: a token handshake over ws:// that fails without a status keeps the original error",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const server = tokenCheckingServer();
    try {
      const error = await assertRejects(
        () =>
          requestServerResponse(
            {
              server: server.url,
              token: "good",
              createSocket: opaquelyFailingSocket(HTTP2_STREAM_ERROR),
            },
            { type: "access.grant.list" },
          ),
        UserError,
      );
      assertStringIncludes(error.message, "Could not connect to");
      assertStringIncludes(error.message, "stream error received");
      assertEquals(error.message.includes("Authentication failed"), false);
      assertEquals(error.message.includes("swamp auth server-login"), false);
    } finally {
      await server.shutdown();
    }
  },
});

Deno.test({
  name:
    "requestServerResponse: a token handshake over ws:// refused by ALPN keeps the original error and never says the token was refused",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const server = tokenCheckingServer();
    try {
      const error = await assertRejects(
        () =>
          requestServerResponse(
            {
              server: server.url,
              token: "stale",
              createSocket: opaquelyFailingSocket(NO_APPLICATION_PROTOCOL),
            },
            { type: "access.grant.list" },
          ),
        UserError,
      );
      assertStringIncludes(error.message, "NoApplicationProtocol");
      assertEquals(error.message.includes("refused the token"), false);
    } finally {
      await server.shutdown();
    }
  },
});

Deno.test({
  name:
    "remote run: a handshake rejected without a status is classified from the probe's 429",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const server = rateLimitingServer();
    try {
      const error = await assertRejects(async () => {
        for await (
          const _ of runWorkflowOverServer({
            server: server.url,
            payload: { workflowIdOrName: "wf" },
            createSocket: opaquelyFailingSocket(HTTP2_STREAM_ERROR),
          })
          // deno-lint-ignore no-empty
        ) {}
      }, UserError);
      assertStringIncludes(error.message, "Rate-limited");
    } finally {
      await server.shutdown();
    }
  },
});

function rateLimitingServer(): {
  url: string;
  shutdown: () => Promise<void>;
} {
  const server = Deno.serve(
    { port: 0, hostname: "127.0.0.1", onListen: () => {} },
    (req) => {
      if (req.headers.get("upgrade") === "websocket") {
        return new Response("Too Many Requests", { status: 429 });
      }
      const url = new URL(req.url);
      if (url.pathname === "/health") {
        return Response.json({ status: "ok" });
      }
      return new Response("Not found", { status: 404 });
    },
  );
  return {
    url: `ws://127.0.0.1:${server.addr.port}`,
    shutdown: () => server.shutdown(),
  };
}

Deno.test({
  name:
    "remote run: rate-limited WebSocket upgrade shows rate-limit error, not auth failure",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const server = rateLimitingServer();
    try {
      const error = await assertRejects(async () => {
        for await (
          const _ of runWorkflowOverServer({
            server: server.url,
            payload: { workflowIdOrName: "wf" },
          })
          // deno-lint-ignore no-empty
        ) {}
      }, UserError);
      assertStringIncludes(error.message, "Rate-limited");
      assertEquals(error.message.includes("Authentication failed"), false);
    } finally {
      await server.shutdown();
    }
  },
});

Deno.test({
  name:
    "requestServerResponse: rate-limited WebSocket upgrade shows rate-limit error, not auth failure",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const server = rateLimitingServer();
    try {
      const error = await assertRejects(
        () =>
          requestServerResponse(
            { server: server.url },
            { type: "test.request" },
          ),
        UserError,
      );
      assertStringIncludes(error.message, "Rate-limited");
      assertEquals(error.message.includes("Authentication failed"), false);
    } finally {
      await server.shutdown();
    }
  },
});

Deno.test({
  name:
    "remote run: auth rejection still shows authentication error (not rate-limit)",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const server = authRejectingServer();
    try {
      const error = await assertRejects(async () => {
        for await (
          const _ of runWorkflowOverServer({
            server: server.url,
            payload: { workflowIdOrName: "wf" },
          })
          // deno-lint-ignore no-empty
        ) {}
      }, UserError);
      assertStringIncludes(error.message, "Authentication failed");
      assertEquals(error.message.includes("Rate-limited"), false);
    } finally {
      await server.shutdown();
    }
  },
});

Deno.test({
  name:
    "remote run: when a reconnect after a server close is refused, the error names the close reason",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    // First connection: the run starts, then the token expires (4002). Every
    // reconnect is refused at the upgrade, as serve does for an expired token.
    let upgrades = 0;
    const server = Deno.serve(
      { port: 0, hostname: "127.0.0.1", onListen: () => {} },
      (req) => {
        upgrades++;
        if (upgrades > 1) {
          return new Response("Unauthorized: expired", { status: 401 });
        }
        const { socket, response } = Deno.upgradeWebSocket(req);
        socket.onmessage = (event) => {
          const request = JSON.parse(event.data as string);
          socket.send(JSON.stringify({
            type: "event",
            id: request.id,
            event: {
              kind: "started",
              runId: "run-expired",
              workflowName: "wf",
              seq: 1,
            },
          }));
          setTimeout(
            () =>
              socket.close(
                4002,
                "Session expired: token expired, re-authenticate with a new token",
              ),
            20,
          );
        };
        return response;
      },
    );
    try {
      const error = await assertRejects(async () => {
        for await (
          const _ of runWorkflowOverServer({
            server: `ws://127.0.0.1:${server.addr.port}`,
            payload: { workflowIdOrName: "wf" },
          })
          // deno-lint-ignore no-empty
        ) {}
      }, UserError);
      assertStringIncludes(
        error.message,
        "(code 4002: Session expired: token expired, re-authenticate with a new token)",
      );
      assertStringIncludes(error.message, "reconnecting failed");
      assertStringIncludes(error.message, "swamp run history");
      assertEquals(upgrades, 2, "one reconnect attempt, then stop");
    } finally {
      await server.shutdown();
    }
  },
});

Deno.test({
  name:
    "remote run: a revoked session (4003) after the run started reports why instead of reconnecting",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const server = scriptedServer((request, reply, socket) => {
      if (request.type === "run.attach") {
        // Answered so that a client wrongly reattaching finishes the run
        // (and fails assertRejects) rather than waiting forever.
        reply({
          type: "run.attached",
          id: request.id,
          payload: {
            runId: "run-revoked",
            kind: "workflow-run",
            startedAt: "2026-08-01T00:00:00Z",
          },
        });
        reply({
          type: "event",
          id: request.id,
          event: { kind: "completed", status: "succeeded", seq: 2 },
        });
        reply({ type: "done", id: request.id });
        return;
      }
      reply({
        type: "event",
        id: request.id,
        event: {
          kind: "started",
          runId: "run-revoked",
          workflowName: "wf",
          seq: 1,
        },
      });
      setTimeout(
        () => socket.close(4003, "Session revoked: token revoked"),
        20,
      );
    });
    try {
      const error = await assertRejects(async () => {
        for await (
          const _ of runWorkflowOverServer({
            server: server.url,
            payload: { workflowIdOrName: "wf" },
          })
          // deno-lint-ignore no-empty
        ) {}
      }, UserError);
      assertStringIncludes(
        error.message,
        "(code 4003: Session revoked: token revoked)",
      );
      assertStringIncludes(error.message, "swamp run history");
      assertEquals(
        server.received.some((r) =>
          (r as { type: string }).type === "run.attach"
        ),
        false,
        "a revoked credential must not be used to reattach",
      );
    } finally {
      await server.shutdown();
    }
  },
});

Deno.test({
  name:
    "remote run: reconnects and sends run.attach after socket drop with known runId",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    let connectionCount = 0;
    const server = scriptedServer((request, reply, socket) => {
      connectionCount++;
      if (request.type === "workflow.run") {
        reply({
          type: "event",
          id: request.id,
          event: {
            kind: "started",
            runId: "run-123",
            workflowName: "wf",
            seq: 1,
          },
        });
        reply({
          type: "event",
          id: request.id,
          event: { kind: "job_started", jobName: "job1", seq: 2 },
        });
        setTimeout(() => socket.close(), 20);
      } else if (request.type === "run.attach") {
        reply({
          type: "run.attached",
          id: request.id,
          payload: {
            runId: "run-123",
            kind: "workflow-run",
            startedAt: "2026-08-01T00:00:00Z",
          },
        });
        reply({
          type: "event",
          id: request.id,
          event: { kind: "completed", status: "succeeded", seq: 3 },
        });
        reply({ type: "done", id: request.id });
      }
    });
    try {
      const events: string[] = [];
      for await (
        const event of runWorkflowOverServer({
          server: server.url,
          payload: { workflowIdOrName: "wf" },
        })
      ) {
        events.push(event.kind);
      }
      assertEquals(events, ["started", "job_started", "completed"]);
      assertEquals(connectionCount >= 2, true);
      const attachReq = server.received.find(
        (r) => (r as { type: string }).type === "run.attach",
      ) as { type: string; payload: { runId: string; afterSeq: number } };
      assertEquals(attachReq.payload.runId, "run-123");
      assertEquals(attachReq.payload.afterSeq, 2);
    } finally {
      await server.shutdown();
    }
  },
});

Deno.test({
  name: "remote run: handles run.elsewhere by retrying through load balancer",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    let elsewhereCount = 0;
    const server = scriptedServer((request, reply, socket) => {
      if (request.type === "workflow.run") {
        reply({
          type: "event",
          id: request.id,
          event: {
            kind: "started",
            runId: "run-456",
            workflowName: "wf",
            seq: 1,
          },
        });
        setTimeout(() => socket.close(), 20);
        return;
      }
      if (request.type === "run.attach") {
        elsewhereCount++;
        if (elsewhereCount <= 2) {
          reply({
            type: "run.elsewhere",
            id: request.id,
            payload: { runId: "run-456", instanceId: "instance-other" },
          });
          return;
        }
        reply({
          type: "run.attached",
          id: request.id,
          payload: {
            runId: "run-456",
            kind: "workflow-run",
            startedAt: "2026-08-01T00:00:00Z",
          },
        });
        reply({
          type: "event",
          id: request.id,
          event: { kind: "completed", status: "succeeded", seq: 3 },
        });
        reply({ type: "done", id: request.id });
      }
    });
    try {
      const events: string[] = [];
      for await (
        const event of runWorkflowOverServer({
          server: server.url,
          payload: { workflowIdOrName: "wf" },
        })
      ) {
        events.push(event.kind);
      }
      assertEquals(events, ["started", "completed"]);
      assertEquals(elsewhereCount, 3);
      const attachRequests = server.received.filter(
        (r) => (r as { type: string }).type === "run.attach",
      );
      assertEquals(attachRequests.length, 3);
    } finally {
      await server.shutdown();
    }
  },
});

Deno.test({
  name: "remote run: run.interrupted throws UserError with instance details",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const server = scriptedServer((request, reply, socket) => {
      if (request.type === "workflow.run") {
        reply({
          type: "event",
          id: request.id,
          event: {
            kind: "started",
            runId: "run-dead",
            workflowName: "wf",
            seq: 1,
          },
        });
        setTimeout(() => socket.close(), 20);
      } else if (request.type === "run.attach") {
        reply({
          type: "run.interrupted",
          id: request.id,
          payload: {
            runId: "run-dead",
            instanceId: "dead-instance",
            reason: "instance_dead",
          },
        });
      }
    });
    try {
      const error = await assertRejects(async () => {
        for await (
          const _ of runWorkflowOverServer({
            server: server.url,
            payload: { workflowIdOrName: "wf" },
          })
          // deno-lint-ignore no-empty
        ) {}
      }, UserError);
      assertStringIncludes(error.message, "interrupted");
      assertStringIncludes(error.message, "dead-instance");
    } finally {
      await server.shutdown();
    }
  },
});

Deno.test({
  name:
    "remote run: a server close before the runId is known reports its code and reason",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const server = scriptedServer((_request, _reply, socket) => {
      socket.close(4003, "Session revoked: token revoked");
    });
    try {
      const error = await assertRejects(async () => {
        for await (
          const _ of runWorkflowOverServer({
            server: server.url,
            payload: { workflowIdOrName: "wf" },
          })
          // deno-lint-ignore no-empty
        ) {}
      }, UserError);
      assertStringIncludes(error.message, "closed before the run completed");
      assertStringIncludes(
        error.message,
        "(code 4003: Session revoked: token revoked)",
      );
    } finally {
      await server.shutdown();
    }
  },
});

Deno.test({
  name:
    "remote run: does not attempt reconnect when socket drops before runId is known",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const server = scriptedServer((_request, _reply, socket) => {
      socket.close();
    });
    try {
      const error = await assertRejects(async () => {
        for await (
          const _ of runWorkflowOverServer({
            server: server.url,
            payload: { workflowIdOrName: "wf" },
          })
          // deno-lint-ignore no-empty
        ) {}
      }, UserError);
      assertStringIncludes(error.message, "closed before the run completed");
    } finally {
      await server.shutdown();
    }
  },
});

Deno.test({
  name:
    "requestServerResponse: sends token via Authorization header, not query param",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    let capturedUrl: string | undefined;
    let capturedAuthHeader: string | null | undefined;
    const server = Deno.serve(
      { port: 0, hostname: "127.0.0.1", onListen: () => {} },
      (req) => {
        capturedUrl = req.url;
        capturedAuthHeader = req.headers.get("authorization");
        const { socket, response } = Deno.upgradeWebSocket(req);
        socket.onmessage = (event) => {
          const parsed = JSON.parse(event.data as string);
          socket.send(JSON.stringify({
            type: parsed.type,
            id: parsed.id,
            payload: { ok: true },
          }));
        };
        return response;
      },
    );
    try {
      const url = `ws://127.0.0.1:${server.addr.port}`;
      await requestServerResponse<{ ok: boolean }>(
        { server: url, token: "mytoken.secret" },
        { type: "test" },
      );
      assertEquals(capturedAuthHeader, "Bearer mytoken.secret");
      const parsedUrl = new URL(capturedUrl!);
      assertEquals(parsedUrl.searchParams.has("token"), false);
    } finally {
      await server.shutdown();
    }
  },
});

Deno.test({
  name: "requestServerResponse: extra headers passed alongside Authorization",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    let capturedAuthHeader: string | null | undefined;
    let capturedCustomHeader: string | null | undefined;
    const server = Deno.serve(
      { port: 0, hostname: "127.0.0.1", onListen: () => {} },
      (req) => {
        capturedAuthHeader = req.headers.get("authorization");
        capturedCustomHeader = req.headers.get("x-custom");
        const { socket, response } = Deno.upgradeWebSocket(req);
        socket.onmessage = (event) => {
          const parsed = JSON.parse(event.data as string);
          socket.send(JSON.stringify({
            type: parsed.type,
            id: parsed.id,
            payload: { ok: true },
          }));
        };
        return response;
      },
    );
    try {
      const url = `ws://127.0.0.1:${server.addr.port}`;
      await requestServerResponse<{ ok: boolean }>(
        {
          server: url,
          token: "tok.sec",
          headers: { "X-Custom": "proxy-value" },
        },
        { type: "test" },
      );
      assertEquals(capturedAuthHeader, "Bearer tok.sec");
      assertEquals(capturedCustomHeader, "proxy-value");
    } finally {
      await server.shutdown();
    }
  },
});

Deno.test({
  name:
    "remote run: reconnect sends Authorization header, not query param token",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const capturedHeaders: (string | null)[] = [];
    const capturedUrls: string[] = [];
    let connectionCount = 0;
    const server = Deno.serve(
      { port: 0, hostname: "127.0.0.1", onListen: () => {} },
      (req) => {
        capturedHeaders.push(req.headers.get("authorization"));
        capturedUrls.push(req.url);
        connectionCount++;
        const { socket, response } = Deno.upgradeWebSocket(req);
        socket.onmessage = (event) => {
          const parsed = JSON.parse(event.data as string);
          if (parsed.type === "workflow.run") {
            socket.send(JSON.stringify({
              type: "event",
              id: parsed.id,
              event: {
                kind: "started",
                runId: "run-abc",
                workflowName: "wf",
                seq: 1,
              },
            }));
            setTimeout(() => socket.close(), 20);
          } else if (parsed.type === "run.attach") {
            socket.send(JSON.stringify({
              type: "run.attached",
              id: parsed.id,
              payload: {
                runId: "run-abc",
                kind: "workflow-run",
                startedAt: "2026-08-01T00:00:00Z",
              },
            }));
            socket.send(JSON.stringify({
              type: "event",
              id: parsed.id,
              event: { kind: "completed", status: "succeeded", seq: 2 },
            }));
            socket.send(JSON.stringify({ type: "done", id: parsed.id }));
          }
        };
        return response;
      },
    );
    try {
      const url = `ws://127.0.0.1:${server.addr.port}`;
      for await (
        const _ of runWorkflowOverServer({
          server: url,
          token: "tok.reconnect-secret",
          payload: { workflowIdOrName: "wf" },
        })
      ) { /* consume */ }
      assertEquals(connectionCount >= 2, true);
      for (let i = 0; i < capturedHeaders.length; i++) {
        assertEquals(
          capturedHeaders[i],
          "Bearer tok.reconnect-secret",
        );
        const parsed = new URL(capturedUrls[i]);
        assertEquals(parsed.searchParams.has("token"), false);
      }
    } finally {
      await server.shutdown();
    }
  },
});

Deno.test("createTlsHttpClient: turns a cert-store failure into guidance", () => {
  const error = assertThrows(
    () =>
      createTlsHttpClient({}, () => {
        throw new Error("SecTrustSettingsCopyCertificates failed");
      }),
    UserError,
  );
  assertStringIncludes(error.message, "SecTrustSettingsCopyCertificates");
  assertStringIncludes(error.message, "DENO_TLS_CA_STORE=mozilla");
});

Deno.test("createTlsHttpClient: its guidance renders without a duplicate hint", () => {
  const error = assertThrows(
    () =>
      createTlsHttpClient({}, () => {
        throw new Error(
          "Failed to load platform certificates: SecTrustSettingsCopyCertificates failed",
        );
      }),
    UserError,
  );
  const logs: string[] = [];
  const originalError = console.error;
  console.error = (...args: unknown[]) => logs.push(args.join(" "));
  try {
    renderError(error);
  } finally {
    console.error = originalError;
  }
  assertEquals(logs.length, 1);
  assertEquals(logs[0].split("DENO_TLS_CA_STORE=mozilla").length, 2);
});

Deno.test("createTlsHttpClient: returns the client when the store loads", () => {
  using client = createTlsHttpClient();
  assertEquals(typeof client.close, "function");
});

const NOT_BASE64_PEM =
  "-----BEGIN CERTIFICATE-----\nnot base64 !!!\n-----END CERTIFICATE-----\n";
const NOT_A_CERTIFICATE_PEM =
  "-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----\n";

function fakeClient(onClose: () => void): Deno.HttpClient {
  return { close: onClose, [Symbol.dispose]: onClose } as Deno.HttpClient;
}

Deno.test("createTlsHttpClient: blames the CA certificates when the store loads without them", () => {
  const attempts: Deno.CreateHttpClientOptions[] = [];
  let closed = 0;
  const error = assertThrows(
    () =>
      createTlsHttpClient(
        { caCerts: ["bad"], proxy: { url: "http://proxy:3128" } },
        (options) => {
          attempts.push(options);
          if (options.caCerts) {
            throw new Error("Unable to add pem file to certificate store");
          }
          return fakeClient(() => closed++);
        },
      ),
    UserError,
  );
  assertStringIncludes(
    error.message,
    "given by --ca-cert or SWAMP_CA_CERT is not a valid PEM certificate",
  );
  assertStringIncludes(error.message, "Unable to add pem file");
  assertEquals(error.message.includes("OS certificate store"), false);
  assertEquals(attempts[1], { proxy: { url: "http://proxy:3128" } });
  assertEquals(closed, 1);
});

Deno.test("createTlsHttpClient: keeps the store guidance when the store fails without the CA certificates too", () => {
  let calls = 0;
  const error = assertThrows(
    () =>
      createTlsHttpClient({ caCerts: ["pem"] }, () => {
        calls++;
        throw new Error("Failed to load platform certificates");
      }),
    UserError,
  );
  assertEquals(calls, 2);
  assertStringIncludes(
    error.message,
    "Could not read the OS certificate store",
  );
  assertStringIncludes(error.message, "DENO_TLS_CA_STORE=mozilla");
});

Deno.test("createTlsHttpClient: does not retry when no CA certificates were supplied", () => {
  let calls = 0;
  assertThrows(
    () =>
      createTlsHttpClient({}, () => {
        calls++;
        throw new Error("Failed to load platform certificates");
      }),
    UserError,
    "Could not read the OS certificate store",
  );
  assertEquals(calls, 1);
});

Deno.test("createTlsHttpClient: Deno's refusal of a malformed CA file is reported as that file", () => {
  for (const pem of [NOT_BASE64_PEM, NOT_A_CERTIFICATE_PEM]) {
    const error = assertThrows(
      () => createTlsHttpClient({ caCerts: [pem] }),
      UserError,
    );
    assertStringIncludes(error.message, "is not a valid PEM certificate");
    assertEquals(
      error.message.includes("OS certificate store"),
      false,
      error.message,
    );
  }
});

Deno.test("createTlsHttpClient: names the SWAMP_CA_CERT file that holds the malformed certificate", () => {
  const dir = Deno.makeTempDirSync();
  try {
    const caPath = join(dir, "ca.pem");
    Deno.writeTextFileSync(caPath, NOT_BASE64_PEM);
    resetEnvCaCertsForTesting();
    const error = withMockedEnv({ SWAMP_CA_CERT: caPath }, () =>
      assertThrows(
        () => createTlsHttpClient({ caCerts: [...getEnvCaCerts()!] }),
        UserError,
      ));
    assertStringIncludes(error.message, `'${caPath}'`);
    assertEquals(errorPaths(error), [caPath]);
  } finally {
    resetEnvCaCertsForTesting();
    Deno.removeSync(dir, { recursive: true });
  }
});

Deno.test("diagnoseTlsMessage: sends a bad signature to the CA file", () => {
  const result = diagnoseTlsMessage("invalid peer certificate: BadSignature");
  assertStringIncludes(result!, "invalid peer certificate: BadSignature");
  assertStringIncludes(result!, "--ca-cert or SWAMP_CA_CERT");
  assertStringIncludes(result!, "the CA that signed the server's certificate");
  assertStringIncludes(result!, "a proxy that intercepts TLS");
});

Deno.test("diagnoseTlsMessage: returns guidance for CaUsedAsEndEntity", () => {
  const result = diagnoseTlsMessage(
    "invalid peer certificate: Other(OtherError(CaUsedAsEndEntity))",
  );
  assertStringIncludes(result!, "CA:TRUE");
  assertStringIncludes(result!, "CA:FALSE");
});

Deno.test("diagnoseTlsMessage: returns guidance for UnknownIssuer", () => {
  const result = diagnoseTlsMessage(
    "invalid peer certificate: UnknownIssuer",
  );
  assertStringIncludes(result!, "--ca-cert /path/to/ca.pem");
  assertStringIncludes(result!, "SWAMP_CA_CERT=/path/to/ca.pem");
});

Deno.test("diagnoseTlsMessage: returns guidance for hostname mismatch", () => {
  const result = diagnoseTlsMessage(
    'certificate not valid for name "localhost"; certificate is only valid for DnsName("external.example.com")',
  );
  assertStringIncludes(result!, "does not match the hostname");
});

Deno.test("diagnoseTlsMessage: returns message for expired cert", () => {
  const result = diagnoseTlsMessage(
    "invalid peer certificate: expired",
  );
  assertStringIncludes(result!, "TLS certificate rejected");
});

Deno.test("diagnoseTlsMessage: returns undefined for non-TLS errors", () => {
  assertEquals(diagnoseTlsMessage("connection refused"), undefined);
  assertEquals(diagnoseTlsMessage("DNS lookup failed"), undefined);
});

Deno.test("serverReloadCommand: keeps --server for a clean URL", () => {
  assertEquals(
    serverReloadCommand("ws://127.0.0.1:9090"),
    "swamp serve reload --server ws://127.0.0.1:9090",
  );
});

Deno.test("serverReloadCommand: drops userinfo, query string and fragment", () => {
  const command = serverReloadCommand(
    "wss://zz9user:zz9password@serve.example.com/base?token=zz9token#zz9frag",
  );
  assertEquals(
    command,
    "swamp serve reload --server wss://serve.example.com/base",
  );
  assertEquals(command.includes("zz9"), false);
});

Deno.test("serverReloadCommand: leaves out --server for an unparseable value", () => {
  assertEquals(
    serverReloadCommand("not a url zz9token"),
    "swamp serve reload",
  );
});

Deno.test("writeRemoteIndicator: writes server URL to stderr", () => {
  const calls: string[] = [];
  const originalError = console.error;
  console.error = (...args: unknown[]) => {
    calls.push(args.map(String).join(" "));
  };
  try {
    writeRemoteIndicator("https://serve.example.com");
    assertEquals(calls.length, 1);
    assertStringIncludes(calls[0], "Remote");
    assertStringIncludes(calls[0], "https://serve.example.com");
  } finally {
    console.error = originalError;
  }
});

Deno.test("writeRemoteIndicator: includes a credential-free ws URL unchanged", () => {
  const calls: string[] = [];
  const originalError = console.error;
  console.error = (...args: unknown[]) => {
    calls.push(args.map(String).join(" "));
  };
  try {
    writeRemoteIndicator("wss://internal.corp:4000");
    assertEquals(calls.length, 1);
    assertStringIncludes(calls[0], "wss://internal.corp:4000");
  } finally {
    console.error = originalError;
  }
});

Deno.test("writeRemoteIndicator: hides userinfo, token query and fragment", () => {
  const calls: string[] = [];
  const originalError = console.error;
  console.error = (...args: unknown[]) => {
    calls.push(args.map(String).join(" "));
  };
  try {
    writeRemoteIndicator(
      "http://alice:hunter2@127.0.0.1:9000/?token=abc.s3cret#frag",
    );
    assertEquals(calls.length, 1);
    assertStringIncludes(calls[0], "http://127.0.0.1:9000");
    for (const secret of ["alice", "hunter2", "token", "s3cret", "frag"]) {
      assertEquals(calls[0].includes(secret), false, secret);
    }
  } finally {
    console.error = originalError;
  }
});

Deno.test("writeRemoteIndicator: an unparseable value is not echoed", () => {
  const calls: string[] = [];
  const originalError = console.error;
  console.error = (...args: unknown[]) => {
    calls.push(args.map(String).join(" "));
  };
  try {
    writeRemoteIndicator("not a url s3cret");
    assertEquals(calls.length, 1);
    assertStringIncludes(calls[0], "(invalid URL)");
    assertEquals(calls[0].includes("s3cret"), false);
  } finally {
    console.error = originalError;
  }
});

function capturedIndicator(
  mode: "log" | "json",
  explicitServer: boolean,
): string[] {
  const calls: string[] = [];
  const originalError = console.error;
  console.error = (...args: unknown[]) => {
    calls.push(args.map(String).join(" "));
  };
  setRemoteIndicatorMode(mode, explicitServer);
  try {
    writeRemoteIndicator("https://serve.example.com");
  } finally {
    resetRemoteIndicatorMode();
    console.error = originalError;
  }
  return calls;
}

Deno.test("writeRemoteIndicator: an implicitly routed --json command writes no indicator", () => {
  assertEquals(capturedIndicator("json", false), []);
});

Deno.test("writeRemoteIndicator: an explicit --server keeps the indicator in --json", () => {
  assertEquals(capturedIndicator("json", true).length, 1);
});

Deno.test("writeRemoteIndicator: log mode keeps the indicator whatever routed it", () => {
  assertEquals(capturedIndicator("log", false).length, 1);
  assertEquals(capturedIndicator("log", true).length, 1);
});

Deno.test({
  name:
    "requestServerResponse: an implicitly routed --json error leaves stderr one JSON document (swamp-club#4294)",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const server = scriptedServer((request, reply) => {
      reply({
        type: "error",
        id: request.id,
        error: {
          code: "workflow_approve_failed",
          message: "Step build is not awaiting approval",
        },
      });
    });
    const stderr: string[] = [];
    const originalError = console.error;
    console.error = (...args: unknown[]) => {
      stderr.push(args.map(String).join(" "));
    };
    setRemoteIndicatorMode("json", false);
    try {
      const error = await assertRejects(() =>
        requestServerResponse(
          { server: server.url },
          { type: "workflow.approve" },
        )
      );
      renderError(error, "json");
    } finally {
      resetRemoteIndicatorMode();
      console.error = originalError;
      await server.shutdown();
    }
    const document = JSON.parse(stderr.join("\n"));
    assertEquals(document.code, "workflow_approve_failed");
  },
});

Deno.test("toWebSocketUrl: the invalid-URL error hides credentials", () => {
  const error = assertThrows(
    () => toWebSocketUrl("ftp://alice:hunter2@h:2121/?token=abc.s3cret"),
    UserError,
  );
  assertStringIncludes(error.message, "'ftp://h:2121'");
  for (const secret of ["alice", "hunter2", "s3cret"]) {
    assertEquals(error.message.includes(secret), false, secret);
  }
});

Deno.test("toWebSocketUrl: the invalid-URL error omits an unparseable value", () => {
  const error = assertThrows(
    () => toWebSocketUrl("not a url s3cret"),
    UserError,
  );
  assertEquals(error.message.includes("s3cret"), false);
  assertStringIncludes(error.message, "Invalid --server URL —");
});

Deno.test({
  name:
    "requestServerResponse: SWAMP_SERVE_TIMEOUT_MS env var overrides default timeout",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const server = scriptedServer((_request, _reply) => {
      // Intentionally never reply — triggers timeout
    });
    try {
      await withMockedEnv({ SWAMP_SERVE_TIMEOUT_MS: "200" }, async () => {
        await assertRejects(
          () =>
            requestServerResponse(
              { server: server.url },
              { type: "test.timeout" },
            ),
          UserError,
          "timed out after 200ms",
        );
      });
    } finally {
      await server.shutdown();
    }
  },
});

Deno.test({
  name:
    "requestServerResponse: timeout error message mentions SWAMP_SERVE_TIMEOUT_MS",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const server = scriptedServer((_request, _reply) => {
      // Never reply
    });
    try {
      await assertRejects(
        () =>
          requestServerResponse(
            { server: server.url, timeoutMs: 200 },
            { type: "test.timeout" },
          ),
        UserError,
        "SWAMP_SERVE_TIMEOUT_MS",
      );
    } finally {
      await server.shutdown();
    }
  },
});

Deno.test("openServerSubscription: resolves on the acknowledgement and keeps events sent around it in order", async () => {
  const server = scriptedServer((request, reply) => {
    if (request.type !== "audit.subscribe") return;
    reply({
      type: "audit.event",
      id: "sub-1",
      payload: { event: { id: "a" } },
    });
    reply({
      type: "audit.subscribe",
      id: request.id,
      payload: { subscriptionId: "sub-1" },
    });
    reply({
      type: "audit.event",
      id: "sub-1",
      payload: { event: { id: "b" } },
    });
  });
  try {
    const subscription = await openServerSubscription(
      { server: server.url, token: undefined },
      { type: "audit.subscribe" },
    );
    const ids: unknown[] = [];
    for await (const event of subscription.events) {
      ids.push(event.id);
      if (ids.length === 2) break;
    }
    assertEquals(ids, ["a", "b"]);
    await waitFor(
      () =>
        server.received.some((frame) =>
          (frame as { type?: string }).type === "audit.unsubscribe"
        ),
      "the client to unsubscribe",
    );
  } finally {
    await server.shutdown();
  }
});

Deno.test("openServerSubscription: the events end when serve closes the socket after the acknowledgement", async () => {
  const server = scriptedServer((request, reply, socket) => {
    if (request.type !== "audit.subscribe") return;
    reply({
      type: "audit.subscribe",
      id: request.id,
      payload: { subscriptionId: "sub-1" },
    });
    reply({
      type: "audit.event",
      id: "sub-1",
      payload: { event: { id: "a" } },
    });
    socket.close();
  });
  try {
    const subscription = await openServerSubscription(
      { server: server.url, token: undefined },
      { type: "audit.subscribe" },
    );
    const ids: unknown[] = [];
    for await (const event of subscription.events) ids.push(event.id);
    assertEquals(ids, ["a"]);
  } finally {
    await server.shutdown();
  }
});

Deno.test("openServerSubscription: an error before the acknowledgement rejects with serve's message", async () => {
  const server = scriptedServer((request, reply) => {
    reply({
      type: "error",
      id: request.id,
      error: { code: "forbidden", message: "Not allowed to read audit" },
    });
  });
  try {
    await assertRejects(
      () =>
        openServerSubscription(
          { server: server.url, token: undefined },
          { type: "audit.subscribe" },
        ),
      UserError,
      "Not allowed to read audit",
    );
  } finally {
    await server.shutdown();
  }
});

Deno.test("openServerSubscription: a close before the acknowledgement rejects", async () => {
  const server = scriptedServer((_request, _reply, socket) => {
    socket.close();
  });
  try {
    await assertRejects(
      () =>
        openServerSubscription(
          { server: server.url, token: undefined },
          { type: "audit.subscribe" },
        ),
      UserError,
      "closed the subscription before it began",
    );
  } finally {
    await server.shutdown();
  }
});

Deno.test("openServerSubscription: an abort before the acknowledgement rejects and closes the socket", async () => {
  let serverSocket: WebSocket | undefined;
  let closedByClient = false;
  const server = scriptedServer((_request, _reply, socket) => {
    serverSocket = socket;
    socket.addEventListener("close", () => {
      closedByClient = true;
    });
  });
  try {
    const ac = new AbortController();
    const opening = openServerSubscription(
      { server: server.url, token: undefined, signal: ac.signal },
      { type: "audit.subscribe" },
    );
    await waitFor(() => serverSocket !== undefined, "the subscribe request");
    ac.abort();
    await assertRejects(() => opening, UserError, "Subscription aborted");
    await waitFor(() => closedByClient, "the client to close its socket");
  } finally {
    await server.shutdown();
  }
});

function upgradeFailingServer(status: number): {
  url: string;
  shutdown: () => Promise<void>;
} {
  const server = Deno.serve(
    { port: 0, hostname: "127.0.0.1", onListen: () => {} },
    (req) => {
      if (req.headers.get("upgrade") === "websocket") {
        return new Response("upgrade failed", { status });
      }
      const url = new URL(req.url);
      if (url.pathname === "/health") {
        return Response.json({ status: "ok" });
      }
      return new Response("Not found", { status: 404 });
    },
  );
  return {
    url: `ws://127.0.0.1:${server.addr.port}`,
    shutdown: () => server.shutdown(),
  };
}

Deno.test({
  name:
    "remote run: a 500 on the WebSocket upgrade shows a server error, not an auth failure",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const server = upgradeFailingServer(500);
    try {
      const error = await assertRejects(async () => {
        for await (
          const _ of runWorkflowOverServer({
            server: server.url,
            payload: { workflowIdOrName: "wf" },
          })
          // deno-lint-ignore no-empty
        ) {}
      }, UserError);
      assertStringIncludes(error.message, "Server error (HTTP 500)");
      assertEquals(error.message.includes("Authentication failed"), false);
    } finally {
      await server.shutdown();
    }
  },
});

Deno.test({
  name:
    "requestServerResponse: a 500 on the WebSocket upgrade shows a server error, not an auth failure",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const server = upgradeFailingServer(500);
    try {
      const error = await assertRejects(
        () =>
          requestServerResponse(
            { server: server.url },
            { type: "access.grant.list" },
          ),
        UserError,
      );
      assertStringIncludes(error.message, "Server error (HTTP 500)");
      assertEquals(error.message.includes("Authentication failed"), false);
    } finally {
      await server.shutdown();
    }
  },
});

Deno.test({
  name:
    "requestServerResponse: another non-auth status keeps the original message instead of an auth failure",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const server = upgradeFailingServer(404);
    try {
      const error = await assertRejects(
        () =>
          requestServerResponse(
            { server: server.url },
            { type: "access.grant.list" },
          ),
        UserError,
      );
      assertStringIncludes(error.message, "Invalid status code: 404");
      assertEquals(error.message.includes("Authentication failed"), false);
    } finally {
      await server.shutdown();
    }
  },
});

Deno.test({
  name:
    "requestServerResponse: a redirected handshake names the target and the address to pass",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const server = Deno.serve(
      { port: 0, hostname: "127.0.0.1", onListen: () => {} },
      (req) => {
        if (req.headers.get("upgrade") === "websocket") {
          return new Response(null, {
            status: 308,
            headers: { location: "https://serve.example.test/" },
          });
        }
        return new Response("Not found", { status: 404 });
      },
    );
    try {
      const error = await assertRejects(
        () =>
          requestServerResponse(
            { server: `ws://127.0.0.1:${server.addr.port}` },
            { type: "access.grant.list" },
          ),
        UserError,
      );
      assertStringIncludes(
        error.message,
        "redirected to https://serve.example.test (HTTP 308)",
      );
      assertStringIncludes(
        error.message,
        "pass --server https://serve.example.test",
      );
    } finally {
      await server.shutdown();
    }
  },
});

Deno.test("describeStatuslessFailure: a probed redirect names its target", () => {
  assertEquals(
    describeStatuslessFailure(
      "wss://serve.test/",
      "NoApplicationProtocol",
      301,
      true,
      "https://other.test/",
    ),
    "wss://serve.test redirected to https://other.test (HTTP 301); swamp does not follow redirects, so pass --server https://other.test",
  );
});

Deno.test("formatCommandTarget: is empty without explicit target flags", () => {
  assertEquals(formatCommandTarget({}), "");
});

Deno.test("formatCommandTarget: keeps an explicit server URL", () => {
  assertEquals(
    formatCommandTarget({ server: "ws://build-host:9000" }),
    " --server ws://build-host:9000",
  );
  assertEquals(
    formatCommandTarget({ server: "https://swamp.example.com/serve/" }),
    " --server https://swamp.example.com/serve/",
  );
});

Deno.test("formatCommandTarget: drops userinfo, query string, and fragment from the server", () => {
  assertEquals(
    formatCommandTarget({
      server: "wss://alice:s3cret@swamp.example.com:8443/?token=abc#frag",
    }),
    " --server wss://swamp.example.com:8443",
  );
});

Deno.test("formatCommandTarget: omits an unparseable server", () => {
  assertEquals(formatCommandTarget({ server: "not a url" }), "");
});

Deno.test("formatCommandTarget: shell-quotes a repo dir that needs it", () => {
  assertEquals(
    formatCommandTarget({ repoDir: "./infra" }),
    " --repo-dir ./infra",
  );
  assertEquals(
    formatCommandTarget({ repoDir: "my repo's dir" }),
    ` --repo-dir 'my repo'"'"'s dir'`,
  );
});

/**
 * A serve run whose workflow starts a nested workflow, then drops the
 * connection. It reattaches only by the ids in `attachable` and answers
 * not_found for any other, as serve does for an id it does not know.
 */
function nestedRunServer(attachable: string[]) {
  return scriptedServer((request, reply, socket) => {
    if (request.type === "workflow.run") {
      reply({
        type: "event",
        id: request.id,
        event: {
          kind: "started",
          runId: "run-parent",
          workflowName: "parent",
          seq: 1,
        },
      });
      reply({
        type: "event",
        id: request.id,
        event: {
          kind: "started",
          runId: "run-child",
          parentRunId: "run-parent",
          workflowName: "child",
          seq: 2,
        },
      });
      setTimeout(() => socket.close(), 20);
      return;
    }
    if (request.type === "run.attach") {
      const { runId } = (request as unknown as { payload: { runId: string } })
        .payload;
      if (!attachable.includes(runId)) {
        reply({
          type: "error",
          id: request.id,
          error: {
            code: "not_found",
            message: `No active run with id '${runId}'`,
          },
        });
        return;
      }
      reply({
        type: "run.attached",
        id: request.id,
        payload: {
          runId,
          kind: "workflow-run",
          startedAt: "2026-08-01T00:00:00Z",
        },
      });
      reply({
        type: "event",
        id: request.id,
        event: { kind: "completed", status: "succeeded", seq: 3 },
      });
      reply({ type: "done", id: request.id });
    }
  });
}

function attachedRunIds(
  server: ReturnType<typeof scriptedServer>,
): string[] {
  return server.received
    .filter((r) => (r as { type: string }).type === "run.attach")
    .map((r) => (r as { payload: { runId: string } }).payload.runId);
}

Deno.test({
  name:
    "remote run: reconnects by the run it started, not a nested workflow's run (swamp-club#2470)",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const server = nestedRunServer(["run-parent"]);
    try {
      const events: string[] = [];
      for await (
        const event of runWorkflowOverServer({
          server: server.url,
          payload: { workflowIdOrName: "parent" },
        })
      ) {
        events.push(event.kind);
      }
      assertEquals(events, ["started", "started", "completed"]);
      assertEquals(attachedRunIds(server), ["run-parent"]);
    } finally {
      await server.shutdown();
    }
  },
});

/**
 * answers the one request sent on it in memory; it opens when onopen is
 * assigned, so it does not depend on when requestServerResponse assigns it
 */
function answeringSocket(
  answer: (request: { type: string; id: string }) => Record<string, unknown>,
): () => WebSocket {
  return () => {
    let onopen: (() => void) | null = null;
    const socket = {
      binaryType: "blob",
      onmessage: null as ((event: { data: string }) => void) | null,
      onerror: null,
      onclose: null,
      get onopen() {
        return onopen;
      },
      set onopen(handler: (() => void) | null) {
        onopen = handler;
        if (handler) queueMicrotask(handler);
      },
      send(data: string) {
        const reply = JSON.stringify(answer(JSON.parse(data)));
        queueMicrotask(() => socket.onmessage?.({ data: reply }));
      },
      close() {},
    };
    return socket as unknown as WebSocket;
  };
}

function inMemoryServer(
  answer: Parameters<typeof answeringSocket>[0],
): {
  server: string;
  headers: Record<string, string>;
  createSocket: () => WebSocket;
} {
  return {
    server: "ws://swamp.test",
    headers: {},
    createSocket: answeringSocket(answer),
  };
}

Deno.test("requestNewerServerResponse: a server that rejects the request type is reported as needing an upgrade", async () => {
  const error = await assertRejects(
    () =>
      requestNewerServerResponse(
        "signals",
        inMemoryServer((request) => ({
          type: "error",
          id: request.id,
          error: { code: "invalid_request", message: "Invalid request" },
        })),
        { type: "workflow.signal", payload: {} },
      ),
    UserError,
    "does not support signals",
  );
  assertEquals(error.code, "unsupported_by_server");
});

Deno.test("requestNewerServerResponse: any other refusal and a reply pass through unchanged", async () => {
  const error = await assertRejects(
    () =>
      requestNewerServerResponse(
        "signals",
        inMemoryServer((request) => ({
          type: "error",
          id: request.id,
          error: { code: "not_found", message: "Signal wait not found" },
        })),
        { type: "workflow.signal", payload: {} },
      ),
    UserError,
    "Signal wait not found",
  );
  assertEquals(error.code, "not_found");

  const refused = await assertRejects(
    () =>
      requestNewerServerResponse(
        "signals",
        inMemoryServer((request) => ({
          type: "error",
          id: request.id,
          error: {
            code: "workflow_signal_refused",
            message: "refused",
            details: { refusal: "no_open_wait" },
          },
        })),
        { type: "workflow.signal", payload: {} },
      ),
    ServerResponseError,
    "Server reported workflow_signal_refused: refused",
  );
  assertEquals(refused.code, "workflow_signal_refused");
  assertEquals(refused.name, "UserError");
  assertEquals(refused.details, { refusal: "no_open_wait" });

  const sent: string[] = [];
  assertEquals(
    await requestNewerServerResponse<{ data: number }>(
      "listing signal waits",
      inMemoryServer((request) => {
        sent.push(request.type);
        return { type: "workflow.waits", id: request.id, payload: { data: 1 } };
      }),
      { type: "workflow.waits" },
    ),
    { data: 1 },
  );
  assertEquals(sent, ["workflow.waits"]);
});

function runningWorkflowServer(events: Record<string, unknown>[]) {
  let markClosed!: () => void;
  const closed = new Promise<void>((resolve) => {
    markClosed = resolve;
  });
  const server = scriptedServer((request, reply, socket) => {
    socket.onclose = () => markClosed();
    if (request.type !== "workflow.run") return;
    for (const event of events) {
      reply({ type: "event", id: request.id, event });
    }
  });
  return { ...server, closed };
}

Deno.test({
  name:
    "remote run: a detached run ends at its own started event, closes the socket and sends no cancel",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const server = runningWorkflowServer([
      { kind: "superseded_runs", cancelledRunIds: ["old"] },
      { kind: "started", runId: "child", parentRunId: "run-1" },
      { kind: "started", runId: "run-1", workflowName: "wf" },
      { kind: "job_started", jobId: "j" },
    ]);
    try {
      const events: { kind: string; [key: string]: unknown }[] = [];
      await withMockedEnv(
        { [SWAMP_LOCK_HOLDER_TOKENS]: "100:a+b" },
        async () => {
          for await (
            const event of runWorkflowOverServer({
              server: server.url,
              payload: { workflowIdOrName: "wf" },
              detach: true,
            })
          ) {
            events.push(event);
          }
        },
      );
      await server.closed;

      assertEquals(events.map((e) => e.kind), [
        "superseded_runs",
        "started",
        "started",
      ]);
      assertEquals(events.at(-1)?.runId, "run-1");
      const sent = server.received as {
        type: string;
        payload: Record<string, unknown>;
      }[];
      assertEquals(sent.map((frame) => frame.type), ["workflow.run"]);
      // A detached run outlives the step whose locks the list names.
      assertEquals("lockHolderTokens" in sent[0].payload, false);
    } finally {
      await server.shutdown();
    }
  },
});

Deno.test({
  name:
    "remote run: a detached run refused before it starts fails with the server's error",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const server = scriptedServer((request, reply) => {
      reply({
        type: "error",
        id: request.id,
        error: { code: "max_concurrent", message: "Too many concurrent runs" },
      });
    });
    try {
      await assertRejects(
        async () => {
          for await (
            const _ of runWorkflowOverServer({
              server: server.url,
              payload: { workflowIdOrName: "wf" },
              detach: true,
            })
          ) {
            // No event is expected.
          }
        },
        UserError,
        "Too many concurrent runs",
      );
    } finally {
      await server.shutdown();
    }
  },
});

Deno.test({
  name:
    "remote run: a detached run whose connection closes before started fails",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const server = scriptedServer((_request, _reply, socket) => {
      socket.close();
    });
    try {
      await assertRejects(
        async () => {
          for await (
            const _ of runWorkflowOverServer({
              server: server.url,
              payload: { workflowIdOrName: "wf" },
              detach: true,
            })
          ) {
            // No event is expected.
          }
        },
        UserError,
        "closed before the run completed",
      );
    } finally {
      await server.shutdown();
    }
  },
});

Deno.test({
  name: "remote run: a consumer that stops reading early closes the connection",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const server = runningWorkflowServer([
      { kind: "started", runId: "run-1", workflowName: "wf" },
    ]);
    try {
      for await (
        const _ of runWorkflowOverServer({
          server: server.url,
          payload: { workflowIdOrName: "wf" },
        })
      ) {
        break;
      }
      await server.closed;
      assertEquals(
        (server.received as { type: string }[]).map((frame) => frame.type),
        ["workflow.run"],
      );
    } finally {
      await server.shutdown();
    }
  },
});

Deno.test("resolveServeUrl: with implicit routing off only the --server flag routes; implicitServeUrl still reads env and marker (swamp-club#3985)", () => {
  try {
    withMockedEnv({
      SWAMP_SERVE_URL: "http://env.example.com",
      SWAMP_SERVER_URL: undefined,
    }, () => {
      setMarkerServerAddress("http://marker.example.com");
      setImplicitServeRouting(false);
      assertEquals(resolveServeUrl(undefined), undefined);
      assertEquals(
        resolveServeUrl("http://flag.example.com"),
        "http://flag.example.com",
      );
      assertEquals(implicitServeUrl(), "http://env.example.com");
      resetImplicitServeRouting();
      assertEquals(resolveServeUrl(undefined), "http://env.example.com");
    });
  } finally {
    resetImplicitServeRouting();
    resetMarkerServerAddress();
  }
});

Deno.test("ServerResponseError: serve's inFlight refusal keeps inFlight in --json", () => {
  const json = buildErrorJson(
    new ServerResponseError({
      code: "serve_not_leader",
      message: "The request may already have run",
      details: { inFlight: true },
    }),
  );
  assertEquals(json.code, "serve_not_leader");
  assertEquals(json.inFlight, true);
});

function optionDescription(
  command: Command,
  flag: string,
): string | undefined {
  return command.getBaseOptions(true).find((option) =>
    option.flags.includes(flag)
  )?.description;
}

Deno.test("withRemoteOptions: without texts, --server and --token keep the run-through-serve text", () => {
  const command = withRemoteOptions(new Command());
  assertEquals(optionDescription(command, "--server"), SERVER_DESCRIPTION);
  assertEquals(optionDescription(command, "--token"), TOKEN_DESCRIPTION);
});

Deno.test("withRemoteOptions: a command serve decides says a named serve and its token are used without --server", () => {
  const command = withRemoteOptions(
    new Command(),
    DECIDED_ON_SERVE_OPTION_TEXTS,
  );
  const server = optionDescription(command, "--server");
  assertEquals(server, DECIDED_ON_SERVE_SERVER_DESCRIPTION);
  assertStringIncludes(server ?? "", "serverAddress in .swamp.yaml");
  assertEquals(
    optionDescription(command, "--token"),
    DECIDED_ON_SERVE_TOKEN_DESCRIPTION,
  );
});

Deno.test("withRemoteOptions: a server text alone keeps the default --token text", () => {
  const command = withRemoteOptions(new Command(), { server: "elsewhere" });
  assertEquals(optionDescription(command, "--server"), "elsewhere");
  assertEquals(optionDescription(command, "--token"), TOKEN_DESCRIPTION);
});

function fetchAnswering(
  answer: (body: { type: string; id: string }) => Response,
  calls: { url: string; headers: Headers; body: string }[] = [],
): typeof fetch {
  return ((input: string | URL | Request, init?: RequestInit) => {
    const body = String(init?.body ?? "");
    calls.push({
      url: String(input),
      headers: new Headers(init?.headers),
      body,
    });
    return Promise.resolve(answer(JSON.parse(body)));
  }) as typeof fetch;
}

function ndjson(...frames: Record<string, unknown>[]): Response {
  return new Response(
    frames.map((frame) => JSON.stringify(frame) + "\n").join(""),
    { status: 200, headers: { "content-type": "application/x-ndjson" } },
  );
}

function socketNeverUsed(): () => WebSocket {
  return () => {
    throw new Error("the WebSocket must not be used for this request");
  };
}

Deno.test("requestServerResponse: a large read goes to the HTTP route with the caller's token", async () => {
  const calls: { url: string; headers: Headers; body: string }[] = [];
  const result = await requestServerResponse<{ data: { name: string } }>(
    {
      server: "ws://serve.test:9090",
      token: "secret-token",
      headers: { "x-proxy": "p" },
      createSocket: socketNeverUsed(),
      fetch: fetchAnswering((request) =>
        ndjson(
          { type: "event", id: request.id, event: { kind: "resolving" } },
          {
            type: "data.get",
            id: request.id,
            payload: { data: { name: "d" } },
          },
        ), calls),
    },
    { type: "data.get", payload: { modelIdOrName: "m", dataName: "d" } },
  );

  assertEquals(result.data.name, "d");
  assertEquals(calls.length, 1);
  assertEquals(calls[0].url, "http://serve.test:9090/api/v1/request");
  assertEquals(calls[0].headers.get("authorization"), "Bearer secret-token");
  assertEquals(calls[0].headers.get("x-proxy"), "p");
  assertEquals(JSON.parse(calls[0].body).type, "data.get");
});

Deno.test("requestServerResponse: a request outside the HTTP allowlist stays on the WebSocket", async () => {
  let fetched = false;
  const result = await requestServerResponse<{ grants: unknown[] }>(
    {
      server: "ws://serve.test:9090",
      createSocket: answeringSocket((request) => ({
        type: "access.grant.list",
        id: request.id,
        payload: { grants: [] },
      })),
      fetch: (() => {
        fetched = true;
        return Promise.reject(new Error("unused"));
      }) as typeof fetch,
    },
    { type: "access.grant.list" },
  );

  assertEquals(result.grants, []);
  assertEquals(fetched, false);
});

Deno.test("requestServerResponse: a serve without the HTTP route (404) is asked over the WebSocket", async () => {
  const result = await requestServerResponse<{ data: { name: string } }>(
    {
      server: "ws://serve.test:9090",
      fetch: fetchAnswering(() => new Response("Not found", { status: 404 })),
      createSocket: answeringSocket((request) => ({
        type: "data.get",
        id: request.id,
        payload: { data: { name: "from-socket" } },
      })),
    },
    { type: "data.get" },
  );

  assertEquals(result.data.name, "from-socket");
});

Deno.test("requestServerResponse: an error line rejects with ServerResponseError as on the socket", async () => {
  const error = await assertRejects(
    () =>
      requestServerResponse(
        {
          server: "ws://serve.test:9090",
          createSocket: socketNeverUsed(),
          fetch: fetchAnswering((request) =>
            ndjson({
              type: "error",
              id: request.id,
              error: { code: "not_found", message: "Data not found" },
            })
          ),
        },
        { type: "data.get" },
      ),
    ServerResponseError,
  );
  assertEquals(error.code, "not_found");
  assertStringIncludes(error.message, "Data not found");
});

Deno.test("requestServerResponse: an HTTP reply that ends before the request's reply rejects", async () => {
  await assertRejects(
    () =>
      requestServerResponse(
        {
          server: "ws://serve.test:9090",
          createSocket: socketNeverUsed(),
          fetch: fetchAnswering(() =>
            ndjson({ type: "event", id: "someone-else", event: {} })
          ),
        },
        { type: "data.get" },
      ),
    UserError,
    "closed before a response was received",
  );
});

for (
  const [status, expected] of [
    [401, "swamp auth"],
    [429, "Rate-limited by server"],
  ] as const
) {
  Deno.test(`requestServerResponse: an HTTP ${status} gives the socket path's error`, async () => {
    await assertRejects(
      () =>
        requestServerResponse(
          {
            server: "ws://serve.test:9090",
            createSocket: socketNeverUsed(),
            fetch: fetchAnswering(() =>
              Response.json(
                { code: "x", message: "refused" },
                { status },
              )
            ),
          },
          { type: "data.get" },
        ),
      UserError,
      expected,
    );
  });
}

Deno.test("requestServerResponse: a follower's 503 names the leader like the socket's serve_not_leader error", async () => {
  const error = await assertRejects(
    () =>
      requestServerResponse(
        {
          server: "ws://serve.test:9090",
          createSocket: socketNeverUsed(),
          fetch: fetchAnswering(() =>
            Response.json(
              {
                code: "serve_not_leader",
                message: "This node does not lead",
                leader: { instanceId: "i-1", address: "https://leader" },
              },
              { status: 503 },
            )
          ),
        },
        { type: "data.get" },
      ),
    ServerResponseError,
  );
  assertEquals(error.code, "serve_not_leader");
  assertEquals(error.details, {
    leader: { instanceId: "i-1", address: "https://leader" },
  });
});

Deno.test("requestServerResponse: a socket error after the request was sent is not called a connection failure", async () => {
  const error = await assertRejects(
    () =>
      requestServerResponse(
        {
          server: "ws://serve.test:9090",
          createSocket: () => {
            const socket = {
              binaryType: "blob",
              onmessage: null,
              onopen: null as (() => void) | null,
              onerror: null as ((event: Event) => void) | null,
              onclose: null as ((event: CloseEvent) => void) | null,
              send() {
                queueMicrotask(() =>
                  socket.onerror?.(
                    new ErrorEvent("error", { message: "Frame too large" }),
                  )
                );
              },
              close() {},
            };
            queueMicrotask(() => socket.onopen?.());
            return socket as unknown as WebSocket;
          },
        },
        { type: "access.grant.list" },
      ),
    UserError,
  );
  assertStringIncludes(
    error.message,
    "closed before a response was received: Frame too large",
  );
  assertEquals(error.message.includes("Could not connect"), false);
});

Deno.test("requestServerResponse: an HTTP refusal with a serve code carries the server's reason", async () => {
  const error = await assertRejects(
    () =>
      requestServerResponse(
        {
          server: "ws://serve.test:9090",
          createSocket: socketNeverUsed(),
          fetch: fetchAnswering(() =>
            Response.json(
              {
                code: "payload_too_large",
                message: "Request body exceeds 65536 bytes",
              },
              { status: 413 },
            )
          ),
        },
        { type: "data.query" },
      ),
    ServerResponseError,
  );
  assertEquals(error.code, "payload_too_large");
  assertStringIncludes(error.message, "Request body exceeds 65536 bytes");
});

for (
  const [label, refusal] of [
    [
      "a route that sends the request back (use_websocket)",
      () =>
        Response.json(
          { code: "use_websocket", message: "send it over the WebSocket" },
          { status: 429 },
        ),
    ],
    [
      "a proxy that refuses the POST (405)",
      () => new Response("Method Not Allowed", { status: 405 }),
    ],
    [
      "a plain-text 403 that is not a serve refusal",
      () => new Response("Forbidden: untrusted host", { status: 403 }),
    ],
  ] as const
) {
  Deno.test(`requestServerResponse: ${label} falls back to the WebSocket`, async () => {
    const result = await requestServerResponse<{ data: { name: string } }>(
      {
        server: "ws://serve.test:9090",
        fetch: fetchAnswering(refusal),
        createSocket: answeringSocket((request) => ({
          type: "data.get",
          id: request.id,
          payload: { data: { name: "from-socket" } },
        })),
      },
      { type: "data.get" },
    );
    assertEquals(result.data.name, "from-socket");
  });
}

Deno.test("commandTargetOf: a command's printed commands carry its --repo-dir with its --server, so a hint through serve works from another directory (swamp-club#4338)", () => {
  assertEquals(
    commandTargetOf({ server: "http://swamp.test", repoDir: "/tmp/repo" }),
    " --server http://swamp.test --repo-dir /tmp/repo",
  );
  assertEquals(
    commandTargetOf({ repoDir: "/tmp/repo" }),
    " --repo-dir /tmp/repo",
  );
  assertEquals(commandTargetOf({ server: true, repoDir: 1 }), "");
});

Deno.test("remoteGateRefusalUserError: serve's approve or reject refusal with a local code reads as the local refusal, without the server prefix", () => {
  for (
    const failedCode of [
      "workflow_approve_failed",
      "workflow_reject_failed",
    ] as const
  ) {
    const mapped = remoteGateRefusalUserError(
      new ServerResponseError({
        code: failedCode,
        message: 'Step "build" is not awaiting approval in the suspended run',
        details: { refusalCode: "validation_failed" },
      }),
      failedCode,
    );
    assertInstanceOf(mapped, UserError);
    assertEquals(
      mapped.message,
      'Step "build" is not awaiting approval in the suspended run',
    );
    assertEquals(mapped.code, "validation_failed");
  }
});

Deno.test("remoteGateRefusalUserError: an error serve sent without a local code, with one outside the allowed codes, or for another request is left as it came", () => {
  const cases: [ServerResponseError, "workflow_approve_failed"][] = [
    // an older serve, or an authorization denial
    [
      new ServerResponseError({
        code: "workflow_approve_failed",
        message: "Permission denied",
      }),
      "workflow_approve_failed",
    ],
    [
      new ServerResponseError({
        code: "workflow_approve_failed",
        message: "m",
        details: { refusalCode: "internal_error" },
      }),
      "workflow_approve_failed",
    ],
    [
      new ServerResponseError({
        code: "workflow_approve_failed",
        message: "m",
        details: { refusalCode: 7 },
      }),
      "workflow_approve_failed",
    ],
    [
      new ServerResponseError({
        code: "workflow_reject_failed",
        message: "m",
        details: { refusalCode: "validation_failed" },
      }),
      "workflow_approve_failed",
    ],
  ];
  for (const [error, failedCode] of cases) {
    assertEquals(remoteGateRefusalUserError(error, failedCode), error);
  }
  const plain = new Error("socket closed");
  assertEquals(
    remoteGateRefusalUserError(plain, "workflow_approve_failed"),
    plain,
  );
});

Deno.test("requireGateAttemptCheck: refuses a serve that would drop the attempt, and passes one that checks it", async () => {
  for (
    const [capabilities, refused] of [
      [["literal-inputs"], true],
      [undefined, true],
      [["gate-attempt"], false],
    ] as const
  ) {
    const server = Deno.serve(
      { port: 0, hostname: "127.0.0.1", onListen: () => {} },
      (req) => {
        const { socket, response } = Deno.upgradeWebSocket(req);
        socket.onmessage = (event) => {
          const { id, payload } = JSON.parse(event.data as string);
          assertEquals(payload, { leader: true });
          socket.send(JSON.stringify({
            type: "server.version",
            id,
            payload: {
              version: "1",
              ...(capabilities ? { capabilities } : {}),
            },
          }));
        };
        return response;
      },
    );
    try {
      const target = { server: `ws://127.0.0.1:${server.addr.port}` };
      if (refused) {
        await assertRejects(
          () => requireGateAttemptCheck(target),
          UserError,
          "--suspended-at",
        );
        const jobError = await assertRejects(
          () => requireGateAttemptCheck(target, "--job"),
          UserError,
          "--job",
        );
        assertEquals(jobError.message.includes("--suspended-at"), false);
        await assertRejects(
          () => requireGateAttemptCheck(target, "--job and --suspended-at"),
          UserError,
          "--job and --suspended-at",
        );
      } else {
        await requireGateAttemptCheck(target);
      }
    } finally {
      await server.shutdown();
    }
  }
});

Deno.test("requireSignalScope: refuses a serve that would drop the scope, and passes one that reads it", async () => {
  for (
    const [capabilities, refused] of [
      [["literal-inputs"], true],
      [undefined, true],
      [["signal-scope"], false],
    ] as const
  ) {
    const server = Deno.serve(
      { port: 0, hostname: "127.0.0.1", onListen: () => {} },
      (req) => {
        const { socket, response } = Deno.upgradeWebSocket(req);
        socket.onmessage = (event) => {
          const { id, payload } = JSON.parse(event.data as string);
          assertEquals(payload, { leader: true });
          socket.send(JSON.stringify({
            type: "server.version",
            id,
            payload: {
              version: "1",
              ...(capabilities ? { capabilities } : {}),
            },
          }));
        };
        return response;
      },
    );
    try {
      const target = { server: `ws://127.0.0.1:${server.addr.port}` };
      if (refused) {
        await assertRejects(
          () => requireSignalScope(target),
          UserError,
          "--scope",
        );
      } else {
        await requireSignalScope(target);
      }
    } finally {
      await server.shutdown();
    }
  }
});

function fakeRetryClock(
  onSleep?: (count: number) => Promise<void> | void,
): {
  delays: number[];
  notices: string[];
  options: {
    sleep: (ms: number) => Promise<void>;
    now: () => number;
    random: () => number;
    log: (message: string) => void;
  };
} {
  let now = 0;
  const delays: number[] = [];
  const notices: string[] = [];
  return {
    delays,
    notices,
    options: {
      sleep: async (ms) => {
        delays.push(ms);
        now += ms;
        await onSleep?.(delays.length);
      },
      now: () => now,
      random: () => 0.5,
      log: (message) => notices.push(message),
    },
  };
}

// low, so port 0 never hands it to another process; fetch blocks port 1
const REFUSED_PORT = 2;

/** a serve address that refuses every connect until `movedTo` names a server */
function restartableServe() {
  let port = String(REFUSED_PORT);
  return {
    server: `ws://127.0.0.1:${REFUSED_PORT}`,
    movedTo: (url: string | undefined) => {
      port = url === undefined ? String(REFUSED_PORT) : new URL(url).port;
    },
    createSocket: (url: string, headers?: Record<string, string>) => {
      const target = new URL(url);
      target.port = port;
      return createSocket(target.href, headers);
    },
  };
}

function completingRun(runId: string) {
  return (
    request: { type: string; id: string },
    reply: (frame: Record<string, unknown>) => void,
  ) => {
    reply({
      type: "event",
      id: request.id,
      event: { kind: "started", runId, workflowName: "wf", seq: 1 },
    });
    reply({ type: "done", id: request.id });
  };
}

async function drainRun(
  run: AsyncIterable<{ kind: string }>,
): Promise<string[]> {
  const kinds: string[] = [];
  for await (const event of run) kinds.push(event.kind);
  return kinds;
}

Deno.test({
  name:
    "remote run: a refused connect before the run starts is retried until serve listens",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const serve = restartableServe();
    let server: ReturnType<typeof scriptedServer> | undefined;
    const clock = fakeRetryClock((count) => {
      if (count !== 2) return;
      server = scriptedServer(completingRun("run-1"));
      serve.movedTo(server.url);
    });
    try {
      const kinds = await drainRun(runWorkflowOverServer({
        server: serve.server,
        createSocket: serve.createSocket,
        payload: { workflowIdOrName: "wf" },
        ...clock.options,
      }));
      assertEquals(kinds, ["started"]);
      assertEquals(clock.delays, [1000, 2000]);
      assertEquals(clock.notices.length, 1);
      assertStringIncludes(clock.notices[0], "is restarting");
      assertStringIncludes(clock.notices[0], "up to 120s");
    } finally {
      await server?.shutdown();
    }
  },
});

Deno.test({
  name:
    "remote run: a connect that fails without a refusal, such as a DNS failure, is not retried",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const clock = fakeRetryClock();
    const error = await assertRejects(
      () =>
        drainRun(runWorkflowOverServer({
          server: "ws://nonexistent.invalid:1234",
          payload: { workflowIdOrName: "wf" },
          ...clock.options,
        })),
      UserError,
    );
    assertStringIncludes(error.message, "nonexistent.invalid");
    assertEquals(clock.delays, []);
    assertEquals(clock.notices, []);
  },
});

Deno.test({
  name:
    "remote run: the restart notice names the server without its credentials",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const clock = fakeRetryClock();
    await assertRejects(() =>
      drainRun(runWorkflowOverServer({
        server:
          `ws://alice:hunter2@127.0.0.1:${REFUSED_PORT}/?token=secret#frag`,
        payload: { workflowIdOrName: "wf" },
        restartRetryBudgetMs: 2_000,
        ...clock.options,
      }))
    );
    assertEquals(clock.notices.length, 1);
    assertStringIncludes(clock.notices[0], `127.0.0.1:${REFUSED_PORT}`);
    for (const secret of ["alice", "hunter2", "token=", "secret", "#frag"]) {
      assertEquals(clock.notices[0].includes(secret), false, secret);
    }
  },
});

Deno.test({
  name:
    "remote run: a 503 at the WebSocket upgrade before the run starts is retried",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    let upgrades = 0;
    const server = Deno.serve(
      { port: 0, hostname: "127.0.0.1", onListen: () => {} },
      (req) => {
        upgrades++;
        if (upgrades === 1) {
          return new Response("Service Unavailable", { status: 503 });
        }
        const { socket, response } = Deno.upgradeWebSocket(req);
        socket.onmessage = (event) => {
          const request = JSON.parse(event.data as string);
          completingRun("run-2")(
            request,
            (frame) => socket.send(JSON.stringify(frame)),
          );
        };
        return response;
      },
    );
    const clock = fakeRetryClock();
    try {
      const kinds = await drainRun(runWorkflowOverServer({
        server: `ws://127.0.0.1:${server.addr.port}`,
        payload: { workflowIdOrName: "wf" },
        ...clock.options,
      }));
      assertEquals(kinds, ["started"]);
      assertEquals(clock.delays, [1000]);
      assertStringIncludes(clock.notices[0], "HTTP 503");
    } finally {
      await server.shutdown();
    }
  },
});

for (
  const [code, retryAfterSeconds, expectedDelay] of [
    ["draining", 5, 5250],
    ["draining", undefined, 1000],
    ["not_ready", 2, 2250],
  ] as const
) {
  Deno.test({
    name: `remote run: a ${code} refusal${
      retryAfterSeconds === undefined ? " without retryAfterSeconds" : ""
    } before the run starts is retried`,
    sanitizeOps: false,
    sanitizeResources: false,
    fn: async () => {
      let attempts = 0;
      const server = scriptedServer((request, reply) => {
        attempts++;
        if (attempts === 1) {
          reply({
            type: "error",
            id: request.id,
            error: {
              code,
              message: "serve is restarting",
              ...(retryAfterSeconds !== undefined && { retryAfterSeconds }),
            },
          });
          return;
        }
        completingRun("run-3")(request, reply);
      });
      const clock = fakeRetryClock();
      try {
        const kinds = await drainRun(runModelMethodOverServer({
          server: server.url,
          payload: { modelIdOrName: "m", methodName: "run" },
          ...clock.options,
        }));
        assertEquals(kinds, ["started"]);
        assertEquals(clock.delays, [expectedDelay]);
        assertEquals(
          server.received.map((r) => (r as { type: string }).type),
          ["model.method.run", "model.method.run"],
        );
        assertStringIncludes(clock.notices[0], `(${code})`);
      } finally {
        await server.shutdown();
      }
    },
  });
}

Deno.test({
  name:
    "remote run: the refusal that ends the retries keeps the wait serve asked for",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const server = scriptedServer((request, reply) => {
      reply({
        type: "error",
        id: request.id,
        error: {
          code: "draining",
          message: "serve is shutting down",
          retryAfterSeconds: 5,
        },
      });
    });
    const clock = fakeRetryClock();
    try {
      const error = await assertRejects(
        () =>
          drainRun(runWorkflowOverServer({
            server: server.url,
            payload: { workflowIdOrName: "wf" },
            restartRetryBudgetMs: 6_000,
            ...clock.options,
          })),
        ServerResponseError,
      );
      assertEquals(error.retryAfterSeconds, 5);
      assertStringIncludes(error.message, "after retrying for");
    } finally {
      await server.shutdown();
    }
  },
});

Deno.test({
  name:
    "remote run: a serve still draining when the 120s start budget runs out fails with the refusal and how long it retried",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const server = scriptedServer((request, reply) => {
      reply({
        type: "error",
        id: request.id,
        error: { code: "draining", message: "serve is shutting down" },
      });
    });
    const clock = fakeRetryClock();
    try {
      const error = await assertRejects(
        () =>
          drainRun(runWorkflowOverServer({
            server: server.url,
            payload: { workflowIdOrName: "wf" },
            ...clock.options,
          })),
        ServerResponseError,
      );
      assertEquals(error.code, "draining");
      assertStringIncludes(error.message, "serve is shutting down");
      assertStringIncludes(error.message, "after retrying for 120s");
      assertEquals(clock.delays, [
        1000,
        2000,
        4000,
        ...Array<number>(14).fill(8000),
        1000,
      ]);
      assertEquals(clock.notices.length, 1);
    } finally {
      await server.shutdown();
    }
  },
});

Deno.test({
  name:
    "remote run: a refused connect that outlasts the budget keeps the actionable error and says how long it retried",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const clock = fakeRetryClock();
    const error = await assertRejects(
      () =>
        drainRun(runWorkflowOverServer({
          server: `ws://127.0.0.1:${REFUSED_PORT}`,
          payload: { workflowIdOrName: "wf" },
          ...clock.options,
          restartRetryBudgetMs: 3_000,
        })),
      UserError,
    );
    assertStringIncludes(error.message, "Could not connect to");
    assertStringIncludes(error.message, "after retrying for 3s");
    assertEquals(clock.delays, [1000, 2000]);
  },
});

Deno.test({
  name:
    "remote run: a socket that closes after the request was sent is not retried",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const server = scriptedServer((_request, _reply, socket) => {
      socket.close(1001, "going away");
    });
    const clock = fakeRetryClock();
    try {
      await assertRejects(
        () =>
          drainRun(runWorkflowOverServer({
            server: server.url,
            payload: { workflowIdOrName: "wf" },
            ...clock.options,
          })),
        UserError,
        "closed before the run completed",
      );
      assertEquals(clock.delays, []);
      assertEquals(server.received.length, 1);
    } finally {
      await server.shutdown();
    }
  },
});

type RunConnection =
  | "never opens"
  | ((request: { type: string; id: string }) => Record<string, unknown>[]);

/** one scripted connection per connect, in order; frames are sent in order */
function runSockets(connections: RunConnection[]): {
  createSocket: () => WebSocket;
  sent: { type: string }[];
  connects: () => number;
} {
  const sent: { type: string }[] = [];
  let connects = 0;
  const createSocket = () => {
    const connection = connections[connects++];
    let onopen: (() => void) | null = null;
    const socket = {
      binaryType: "blob",
      readyState: 0,
      onmessage: null as ((event: { data: string }) => void) | null,
      onerror: null,
      onclose: null,
      get onopen() {
        return onopen;
      },
      set onopen(handler: (() => void) | null) {
        onopen = handler;
        if (handler && connection !== "never opens") {
          queueMicrotask(() => {
            socket.readyState = 1;
            handler();
          });
        }
      },
      send(data: string) {
        const request = JSON.parse(data);
        sent.push(request);
        if (typeof connection !== "function") return;
        for (const frame of connection(request)) {
          const text = JSON.stringify(frame);
          queueMicrotask(() => socket.onmessage?.({ data: text }));
        }
      },
      close() {},
    };
    return socket as unknown as WebSocket;
  };
  return { createSocket, sent, connects: () => connects };
}

const completesRun = (request: { id: string }) => [
  {
    type: "event",
    id: request.id,
    event: { kind: "started", runId: "run-f", workflowName: "wf", seq: 1 },
  },
  { type: "done", id: request.id },
];

const refusedNotLeader =
  (details: Record<string, unknown>) => (request: { id: string }) => [{
    type: "error",
    id: request.id,
    error: {
      code: "serve_not_leader",
      message: "This swamp serve node does not lead the datastore.",
      details,
    },
  }];

Deno.test("remote run: a connect that times out before the socket opens is retried, since nothing was sent", async () => {
  const sockets = runSockets(["never opens", completesRun]);
  const clock = fakeRetryClock();
  const kinds = await drainRun(runWorkflowOverServer({
    server: "ws://swamp.test",
    headers: {},
    payload: { workflowIdOrName: "wf" },
    createSocket: sockets.createSocket,
    connectTimeoutMs: 10,
    ...clock.options,
  }));
  assertEquals(kinds, ["started"]);
  assertEquals(sockets.connects(), 2);
  assertEquals(sockets.sent.length, 1);
  assertEquals(clock.delays, [1000]);
  assertStringIncludes(clock.notices[0], "connect timed out");
});

Deno.test("remote run: a connect that times out past the budget exits 75, since nothing ran", async () => {
  const sockets = runSockets(["never opens", "never opens"]);
  const clock = fakeRetryClock();
  const error = await assertRejects(
    () =>
      drainRun(runWorkflowOverServer({
        server: "ws://swamp.test",
        headers: {},
        payload: { workflowIdOrName: "wf" },
        createSocket: sockets.createSocket,
        connectTimeoutMs: 10,
        restartRetryBudgetMs: 1_000,
        ...clock.options,
      })),
    UserError,
  );
  assertStringIncludes(error.message, "Timed out connecting");
  assertEquals(error.code, "datastore_v3_serve_unreachable");
  assertEquals(exitCodeForError(error), 75);
  assertEquals(sockets.sent.length, 0);
});

Deno.test({
  name:
    "remote run: a refused connect that outlasts the budget exits 75, since nothing ran",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const clock = fakeRetryClock();
    const error = await assertRejects(
      () =>
        drainRun(runWorkflowOverServer({
          server: `ws://127.0.0.1:${REFUSED_PORT}`,
          payload: { workflowIdOrName: "wf" },
          ...clock.options,
          restartRetryBudgetMs: 0,
        })),
      UserError,
    );
    assertEquals(error.code, "datastore_v3_serve_unreachable");
    assertEquals(exitCodeForError(error), 75);
  },
});

Deno.test("remote run: a follower's not-leader refusal that never reached the leader is retried until a leader starts the run", async () => {
  const notSent = refusedNotLeader({
    leader: { instanceId: "a", fence: 3, since: "2026-11-12T00:00:00Z" },
  });
  const sockets = runSockets([notSent, notSent, completesRun]);
  const clock = fakeRetryClock();
  const kinds = await drainRun(runWorkflowOverServer({
    server: "ws://swamp.test",
    headers: {},
    payload: { workflowIdOrName: "wf" },
    createSocket: sockets.createSocket,
    ...clock.options,
  }));
  assertEquals(kinds, ["started"]);
  assertEquals(sockets.sent.map((r) => r.type), [
    "workflow.run",
    "workflow.run",
    "workflow.run",
  ]);
  assertEquals(clock.delays, [1000, 2000]);
  assertStringIncludes(clock.notices[0], "serve_not_leader");
});

Deno.test("remote run: a not-leader refusal relayed in flight is never sent again and exits 1 as a run that may have started", async () => {
  const sockets = runSockets([
    refusedNotLeader({ inFlight: true }),
    completesRun,
  ]);
  const clock = fakeRetryClock();
  const error = await assertRejects(
    () =>
      drainRun(runModelMethodOverServer({
        server: "ws://swamp.test",
        headers: {},
        payload: { modelIdOrName: "m", methodName: "run" },
        createSocket: sockets.createSocket,
        ...clock.options,
      })),
    UserError,
  );
  assertEquals(error.code, COMMIT_MAY_LAND_CODE);
  assertEquals(exitCodeForError(error), 1);
  assertStringIncludes(error.message, "swamp run history");
  assertEquals(sockets.sent.length, 1);
  assertEquals(clock.delays, []);
});

Deno.test({
  name:
    "remote run: a reattach survives refused connects while serve restarts, then attaches after the last seen event",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const serve = restartableServe();
    const first = scriptedServer((request, reply, socket) => {
      reply({
        type: "event",
        id: request.id,
        event: { kind: "started", runId: "run-r", workflowName: "wf", seq: 1 },
      });
      reply({
        type: "event",
        id: request.id,
        event: { kind: "job_started", jobName: "j", seq: 2 },
      });
      setTimeout(() => socket.close(1001, "serve shutting down"), 20);
    });
    serve.movedTo(first.url);
    let second: ReturnType<typeof scriptedServer> | undefined;
    const clock = fakeRetryClock(async (count) => {
      if (count === 1) {
        serve.movedTo(undefined);
        await first.shutdown();
      }
      if (count === 3) {
        second = scriptedServer((request, reply) => {
          reply({
            type: "event",
            id: request.id,
            event: { kind: "completed", status: "succeeded", seq: 3 },
          });
          reply({ type: "done", id: request.id });
        });
        serve.movedTo(second.url);
      }
    });
    try {
      const kinds = await drainRun(runWorkflowOverServer({
        server: serve.server,
        createSocket: serve.createSocket,
        payload: { workflowIdOrName: "wf" },
        ...clock.options,
      }));
      assertEquals(kinds, ["started", "job_started", "completed"]);
      assertEquals(clock.delays, [1000, 2000, 4000]);
      assertEquals(clock.notices.length, 1);
      assertStringIncludes(clock.notices[0], "up to 120s");
      const attach = second?.received[0] as {
        type: string;
        payload: { runId: string; afterSeq: number };
      };
      assertEquals(attach.type, "run.attach");
      assertEquals(attach.payload.runId, "run-r");
      assertEquals(attach.payload.afterSeq, 2);
    } finally {
      await first.shutdown().catch(() => {});
      await second?.shutdown();
    }
  },
});

Deno.test({
  name:
    "remote run: a reattach that cannot reach serve within its budget names the close reason",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const serve = restartableServe();
    const first = scriptedServer((request, reply, socket) => {
      reply({
        type: "event",
        id: request.id,
        event: { kind: "started", runId: "run-g", workflowName: "wf", seq: 1 },
      });
      setTimeout(() => socket.close(1001, "serve shutting down"), 20);
    });
    serve.movedTo(first.url);
    const clock = fakeRetryClock(async (count) => {
      if (count === 1) {
        serve.movedTo(undefined);
        await first.shutdown();
      }
    });
    try {
      const error = await assertRejects(
        () =>
          drainRun(runWorkflowOverServer({
            server: serve.server,
            createSocket: serve.createSocket,
            payload: { workflowIdOrName: "wf" },
            ...clock.options,
            reattachBudgetMs: 5_000,
          })),
        UserError,
      );
      assertStringIncludes(error.message, "code 1001: serve shutting down");
      assertStringIncludes(error.message, "could not reconnect within 5s");
      assertStringIncludes(error.message, "swamp run history");
      assertEquals(clock.delays, [1000, 2000, 2000]);
    } finally {
      await first.shutdown().catch(() => {});
    }
  },
});

Deno.test({
  name:
    "remote run: a 401 on reattach stays fatal and is not retried within the budget",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    let upgrades = 0;
    const server = Deno.serve(
      { port: 0, hostname: "127.0.0.1", onListen: () => {} },
      (req) => {
        upgrades++;
        if (upgrades > 1) {
          return new Response("Unauthorized", { status: 401 });
        }
        const { socket, response } = Deno.upgradeWebSocket(req);
        socket.onmessage = (event) => {
          const request = JSON.parse(event.data as string);
          socket.send(JSON.stringify({
            type: "event",
            id: request.id,
            event: { kind: "started", runId: "run-a", workflowName: "wf" },
          }));
          setTimeout(() => socket.close(4002, "Session expired"), 20);
        };
        return response;
      },
    );
    const clock = fakeRetryClock();
    try {
      await assertRejects(
        () =>
          drainRun(runWorkflowOverServer({
            server: `ws://127.0.0.1:${server.addr.port}`,
            payload: { workflowIdOrName: "wf" },
            ...clock.options,
          })),
        UserError,
        "reconnecting failed",
      );
      assertEquals(upgrades, 2);
      assertEquals(clock.delays, [1000]);
    } finally {
      await server.shutdown();
    }
  },
});

Deno.test("requestServerResponse: a 503 shutting_down with Retry-After is retried over HTTP", async () => {
  const calls: { url: string; headers: Headers; body: string }[] = [];
  const clock = fakeRetryClock();
  const result = await requestServerResponse<{ data: { name: string } }>(
    {
      server: "ws://serve.test:9090",
      createSocket: socketNeverUsed(),
      ...clock.options,
      fetch: fetchAnswering((request) =>
        calls.length === 1
          ? Response.json(
            { code: "shutting_down", message: "serve is shutting down" },
            { status: 503, headers: { "retry-after": "2" } },
          )
          : ndjson({
            type: "data.get",
            id: request.id,
            payload: { data: { name: "d" } },
          }), calls),
    },
    { type: "data.get" },
  );
  assertEquals(result.data.name, "d");
  assertEquals(calls.length, 2);
  assertEquals(clock.delays, [2250]);
  assertEquals(clock.notices.length, 1);
  assertStringIncludes(clock.notices[0], "shutting_down");
});

Deno.test("requestServerResponse: a 503 shutting_down without Retry-After is not retried", async () => {
  const calls: { url: string; headers: Headers; body: string }[] = [];
  const clock = fakeRetryClock();
  await assertRejects(
    () =>
      requestServerResponse(
        {
          server: "ws://serve.test:9090",
          createSocket: socketNeverUsed(),
          ...clock.options,
          fetch: fetchAnswering(() =>
            Response.json(
              { code: "shutting_down", message: "serve is shutting down" },
              { status: 503 },
            ), calls),
        },
        { type: "data.get" },
      ),
    ServerResponseError,
    "serve is shutting down",
  );
  assertEquals(calls.length, 1);
  assertEquals(clock.delays, []);
});

Deno.test("requestServerResponse: a draining frame on the WebSocket is retried", async () => {
  let attempts = 0;
  const clock = fakeRetryClock();
  const result = await requestServerResponse<{ grants: unknown[] }>(
    {
      server: "ws://serve.test:9090",
      ...clock.options,
      createSocket: answeringSocket((request) =>
        ++attempts === 1
          ? {
            type: "error",
            id: request.id,
            error: { code: "draining", message: "draining" },
          }
          : {
            type: "access.grant.list",
            id: request.id,
            payload: { grants: [] },
          }
      ),
    },
    { type: "access.grant.list" },
  );
  assertEquals(result.grants, []);
  assertEquals(attempts, 2);
  assertEquals(clock.delays, [1000]);
});

Deno.test({
  name:
    "remote run: a run parked by a planned restart is followed to its end by the next process, every continued event received",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    let attaches = 0;
    const server = scriptedServer((request, reply, socket) => {
      if (request.type === "workflow.run") {
        reply({
          type: "event",
          id: request.id,
          event: {
            kind: "started",
            runId: "run-parked",
            workflowName: "wf",
            seq: 1,
          },
        });
        reply({
          type: "event",
          id: request.id,
          event: { kind: "step_completed", jobId: "main", stepId: "a", seq: 2 },
        });
        // the restart closes the socket without a terminal frame
        setTimeout(() => socket.close(), 20);
        return;
      }
      if (request.type === "run.attach") {
        attaches++;
        // the new process answers elsewhere until its continuation registers
        if (attaches === 1) {
          reply({
            type: "run.elsewhere",
            id: request.id,
            payload: { runId: "run-parked", instanceId: "serve-new" },
          });
          return;
        }
        reply({
          type: "run.attached",
          id: request.id,
          payload: {
            runId: "run-parked",
            kind: "workflow-resume",
            startedAt: "2026-11-16T00:00:00Z",
          },
        });
        // the continued run's seqs start above the parked stream's last
        reply({
          type: "event",
          id: request.id,
          event: { kind: "step_completed", jobId: "main", stepId: "b", seq: 3 },
        });
        reply({
          type: "event",
          id: request.id,
          event: { kind: "completed", status: "succeeded", seq: 4 },
        });
        reply({ type: "done", id: request.id });
      }
    });
    try {
      const events: string[] = [];
      for await (
        const event of runWorkflowOverServer({
          server: server.url,
          payload: { workflowIdOrName: "wf" },
        })
      ) {
        events.push(
          event.kind === "step_completed"
            ? `step_completed:${String(event.stepId)}`
            : event.kind,
        );
      }
      assertEquals(events, [
        "started",
        "step_completed:a",
        "step_completed:b",
        "completed",
      ]);
      const attachRequests = server.received.filter(
        (r) => (r as { type: string }).type === "run.attach",
      ) as Array<{ payload: { afterSeq?: number } }>;
      assertEquals(attachRequests.map((r) => r.payload.afterSeq), [2, 2]);
    } finally {
      await server.shutdown();
    }
  },
});

Deno.test("remote run: once the run has started, a follower losing its leader reattaches to the run rather than failing", async () => {
  const startedThenLeaderGone = (request: { id: string }) => [
    {
      type: "event",
      id: request.id,
      event: { kind: "started", runId: "run-f", workflowName: "wf", seq: 1 },
    },
    {
      type: "error",
      id: request.id,
      error: {
        code: "serve_not_leader",
        message: "The leader changed or stopped answering before it replied.",
        details: { inFlight: true },
      },
    },
  ];
  const attachedToEnd = (request: { id: string }) => [
    {
      type: "event",
      id: request.id,
      event: { kind: "completed", runId: "run-f", workflowName: "wf", seq: 2 },
    },
    { type: "done", id: request.id },
  ];
  const sockets = runSockets([startedThenLeaderGone, attachedToEnd]);
  const clock = fakeRetryClock();
  const kinds = await drainRun(runWorkflowOverServer({
    server: "ws://swamp.test",
    headers: {},
    payload: { workflowIdOrName: "wf" },
    createSocket: sockets.createSocket,
    ...clock.options,
  }));
  assertEquals(kinds, ["started", "completed"]);
  assertEquals(sockets.sent.map((r) => r.type), ["workflow.run", "run.attach"]);
  const attach = sockets.sent[1] as unknown as {
    payload: { runId: string; afterSeq: number };
  };
  assertEquals([attach.payload.runId, attach.payload.afterSeq], ["run-f", 1]);
});

function partFrame(id: string, items: unknown[]): Record<string, unknown> {
  return { type: "data.query.part", id, payload: { items } };
}

function streamedResponse(text: string, chunkBytes: number): Response {
  const bytes = new TextEncoder().encode(text);
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        for (let i = 0; i < bytes.length; i += chunkBytes) {
          controller.enqueue(bytes.slice(i, i + chunkBytes));
        }
        controller.close();
      },
    }),
    { status: 200, headers: { "content-type": "application/x-ndjson" } },
  );
}

function framesSocket(
  frames: (request: { type: string; id: string }) => (string | ArrayBuffer)[],
): () => WebSocket {
  return () => {
    let onopen: (() => void) | null = null;
    const socket = {
      binaryType: "blob",
      onmessage: null as ((event: { data: unknown }) => void) | null,
      onerror: null,
      onclose: null,
      get onopen() {
        return onopen;
      },
      set onopen(handler: (() => void) | null) {
        onopen = handler;
        if (handler) queueMicrotask(handler);
      },
      send(data: string) {
        for (const frame of frames(JSON.parse(data))) {
          queueMicrotask(() => socket.onmessage?.({ data: frame }));
        }
      },
      close() {},
    };
    return socket as unknown as WebSocket;
  };
}

function gzipFrameOf(frame: Record<string, unknown>): ArrayBuffer {
  const zipped = gzipSync(new TextEncoder().encode(JSON.stringify(frame)));
  return zipped.buffer.slice(
    zipped.byteOffset,
    zipped.byteOffset + zipped.byteLength,
  ) as ArrayBuffer;
}

Deno.test("requestServerParts: parts before the reply are returned in order beside it", async () => {
  const reply = await requestServerParts<{ partItems: number }>(
    {
      server: "ws://serve.test:9090",
      remoteIndicator: false,
      createSocket: socketNeverUsed(),
      fetch: fetchAnswering((request) =>
        ndjson(
          partFrame(request.id, [1, 2]),
          { type: "event", id: request.id, event: { kind: "resolving" } },
          partFrame("someone-else", [99]),
          partFrame(request.id, [3]),
          { type: "data.query", id: request.id, payload: { partItems: 3 } },
        )
      ),
    },
    { type: "data.query", payload: { predicate: "true", inParts: true } },
  );
  assertEquals(reply.payload.partItems, 3);
  assertEquals(reply.parts, [{ items: [1, 2] }, { items: [3] }]);
});

Deno.test("requestServerParts: a part a schema refuses names its index, and the reply is checked too", async () => {
  const send = (parts: unknown[][], partItems: unknown) =>
    requestServerParts<{ partItems: number }>(
      {
        server: "ws://serve.test:9090",
        remoteIndicator: false,
        createSocket: socketNeverUsed(),
        fetch: fetchAnswering((request) =>
          ndjson(
            ...parts.map((items) => partFrame(request.id, items)),
            { type: "data.query", id: request.id, payload: { partItems } },
          )
        ),
      },
      { type: "data.query", payload: { predicate: "true", inParts: true } },
      {
        reply: z.object({ partItems: z.number() }),
        part: z.object({ items: z.array(z.number()) }),
      },
    );
  assertEquals((await send([[1], [2]], 2)).parts, [{ items: [1] }, {
    items: [2],
  }]);
  const badPart = await assertRejects(
    () => send([[1], ["two"]], 2),
    MalformedServerReplyError,
  );
  assertStringIncludes(badPart.message, "at part.1.items.0");
  const badReply = await assertRejects(
    () => send([[1]], "one"),
    MalformedServerReplyError,
  );
  assertStringIncludes(badReply.message, "at partItems");
});

Deno.test("requestServerParts: a serve that replies whole gives the reply and no parts", async () => {
  const reply = await requestServerParts<{ data: { total: number } }>(
    {
      server: "ws://serve.test:9090",
      remoteIndicator: false,
      createSocket: socketNeverUsed(),
      fetch: fetchAnswering((request) =>
        ndjson({
          type: "data.query",
          id: request.id,
          payload: { data: { total: 2 } },
        })
      ),
    },
    { type: "data.query", payload: { predicate: "true", inParts: true } },
  );
  assertEquals(reply, { payload: { data: { total: 2 } }, parts: [] });
});

Deno.test("requestServerParts: lines and characters split across body chunks read whole", async () => {
  const text = "é😀".repeat(50);
  for (const chunkBytes of [1, 2, 3, 7, 64]) {
    const reply = await requestServerParts<{ data: string }>(
      {
        server: "ws://serve.test:9090",
        remoteIndicator: false,
        createSocket: socketNeverUsed(),
        fetch: fetchAnswering((request) =>
          streamedResponse(
            [
              JSON.stringify(partFrame(request.id, [text])),
              JSON.stringify({
                type: "data.query",
                id: request.id,
                payload: { data: text },
              }),
            ].join("\n"),
            chunkBytes,
          )
        ),
      },
      { type: "data.query", payload: { predicate: "true", inParts: true } },
    );
    assertEquals(reply.payload.data, text);
    assertEquals(reply.parts, [{ items: [text] }]);
  }
});

Deno.test("requestServerParts: an error after some parts rejects with ServerResponseError", async () => {
  const error = await assertRejects(
    () =>
      requestServerParts(
        {
          server: "ws://serve.test:9090",
          remoteIndicator: false,
          createSocket: socketNeverUsed(),
          fetch: fetchAnswering((request) =>
            ndjson(partFrame(request.id, [1]), {
              type: "error",
              id: request.id,
              error: { code: "data_query_failed", message: "too large" },
            })
          ),
        },
        { type: "data.query", payload: { predicate: "true", inParts: true } },
      ),
    ServerResponseError,
  );
  assertEquals(error.code, "data_query_failed");
});

Deno.test("requestServerParts: a body that ends after parts but before the reply rejects", async () => {
  await assertRejects(
    () =>
      requestServerParts(
        {
          server: "ws://serve.test:9090",
          remoteIndicator: false,
          createSocket: socketNeverUsed(),
          fetch: fetchAnswering((request) =>
            ndjson(partFrame(request.id, [1]), partFrame(request.id, [2]))
          ),
        },
        { type: "data.query", payload: { predicate: "true", inParts: true } },
      ),
    UserError,
    "closed before a response was received",
  );
});

Deno.test("requestServerParts: a retried request keeps only the parts of the attempt that answered", async () => {
  let attempts = 0;
  const clock = fakeRetryClock();
  const reply = await requestServerParts<{ partItems: number }>(
    {
      server: "ws://serve.test:9090",
      remoteIndicator: false,
      createSocket: socketNeverUsed(),
      ...clock.options,
      fetch: fetchAnswering((request) => {
        attempts++;
        if (attempts === 1) {
          return ndjson(partFrame(request.id, ["stale"]), {
            type: "error",
            id: request.id,
            error: {
              code: "shutting_down",
              message: "serve is restarting",
              retryAfterSeconds: 1,
            },
          });
        }
        return ndjson(partFrame(request.id, ["fresh"]), {
          type: "data.query",
          id: request.id,
          payload: { partItems: 1 },
        });
      }),
    },
    { type: "data.query", payload: { predicate: "true", inParts: true } },
  );
  assertEquals(attempts, 2);
  assertEquals(reply.parts, [{ items: ["fresh"] }]);
});

Deno.test("requestServerParts: over the WebSocket, a compressed part is never overtaken by the reply after it", async () => {
  const reply = await requestServerParts<{ partItems: number }>(
    {
      server: "ws://serve.test:9090",
      remoteIndicator: false,
      fetch: fetchAnswering(() => new Response("Not found", { status: 404 })),
      createSocket: framesSocket((request) => [
        JSON.stringify(partFrame(request.id, ["a"])),
        gzipFrameOf(partFrame(request.id, ["b".repeat(10_000)])),
        JSON.stringify({
          type: "data.query",
          id: request.id,
          payload: { partItems: 2 },
        }),
      ]),
    },
    { type: "data.query", payload: { predicate: "true", inParts: true } },
  );
  assertEquals(reply.payload.partItems, 2);
  assertEquals(reply.parts, [{ items: ["a"] }, {
    items: ["b".repeat(10_000)],
  }]);
});

Deno.test("requestServerResponse: sends the request as given, without asking for parts", async () => {
  const calls: { url: string; headers: Headers; body: string }[] = [];
  await requestServerResponse(
    {
      server: "ws://serve.test:9090",
      remoteIndicator: false,
      createSocket: socketNeverUsed(),
      fetch: fetchAnswering(
        (request) =>
          ndjson({ type: "data.query", id: request.id, payload: { data: {} } }),
        calls,
      ),
    },
    { type: "data.query", payload: { predicate: "true" } },
  );
  assertEquals(JSON.parse(calls[0].body).payload, { predicate: "true" });
});

Deno.test({
  name:
    "requestServerResponse: with a schema, returns the reply itself, and refuses a mismatch once without saying the request failed",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    let requests = 0;
    let payload: unknown = { z: 1, groups: [], added: true };
    const server = scriptedServer((request, reply) => {
      requests++;
      reply({ type: "access.group.list", id: request.id, payload });
    });
    const schema = z.object({ groups: z.array(z.unknown()) });
    const send = () =>
      requestServerResponse<Record<string, unknown>>(
        { server: server.url },
        { type: "access.group.list" },
        schema,
      );
    try {
      // zod's copy would hold groups alone
      assertEquals(JSON.stringify(await send()), JSON.stringify(payload));

      payload = { groups: "none" };
      requests = 0;
      const error = await assertRejects(send, MalformedServerReplyError);
      assertEquals(requests, 1);
      assertEquals(error.code, "malformed_server_reply");
      assertStringIncludes(error.message, "access.group.list");
      assertStringIncludes(error.message, "at groups");
      // a list changes nothing, so the warning would mislead
      assertEquals(error.message.includes("may have taken effect"), false);

      payload = { groups: "none" };
      const unchecked = await requestServerResponse(
        { server: server.url },
        { type: "access.group.list" },
      );
      assertEquals(unchecked, payload);

      await assertRejects(
        () =>
          requestNewerServerResponse(
            "groups",
            { server: server.url },
            { type: "access.group.list" },
            schema,
          ),
        MalformedServerReplyError,
      );
    } finally {
      await server.shutdown();
    }
  },
});

Deno.test("MalformedServerReplyError: a request that changes something may have taken effect, a read says nothing of it", () => {
  const issue = {
    code: "custom" as const,
    message: "expected string",
    path: ["data", "name"],
    input: 1,
  };
  const write = new MalformedServerReplyError(
    "http://serve.test",
    "vault.put",
    issue,
  );
  assertStringIncludes(write.message, "may have taken effect");
  const read = new MalformedServerReplyError(
    "http://serve.test",
    "vault.get",
    issue,
  );
  assertEquals(read.message.includes("may have taken effect"), false);
  const unknown = new MalformedServerReplyError(
    "http://serve.test",
    "some.new.request",
    issue,
  );
  assertStringIncludes(unknown.message, "may have taken effect");
});

Deno.test("MalformedServerReplyError: a long record key from the serve is cut in the path", () => {
  const key = "k".repeat(5000);
  const error = new MalformedServerReplyError(
    "http://serve.test",
    "vault.get",
    {
      code: "custom",
      message: "expected string",
      path: ["data", key, "value"],
      input: 1,
    },
  );
  assertEquals(error.message.includes(key), false);
  assertStringIncludes(error.message, `at data.${"k".repeat(61)}....value`);
});

Deno.test("MalformedServerReplyError: a refused reply's error never carries the value it refused", () => {
  const secret = "swamp_tok_" + crypto.randomUUID();
  const schema = z.object({
    data: z.object({ token: z.string(), id: z.string() }),
  });
  for (
    const reply of [
      { data: { token: secret, id: 7 } },
      { data: { token: [secret], id: "i" } },
      { data: { token: { secret }, id: "i" } },
    ]
  ) {
    const parsed = schema.safeParse(reply);
    assert(!parsed.success);
    const error = new MalformedServerReplyError(
      "http://serve.test",
      "access.token.mint",
      parsed.error.issues[0],
    );
    assertEquals(error.message.includes(secret), false, error.message);
  }
});

// serve forwards these to the leader only so they read its freshest copy
const FORWARDED_FOR_FRESHNESS: ReadonlySet<string> = new Set([
  "access.token.reveal",
  "worker.token.reveal",
  "access.integration.list",
  "access.delegation.list",
  // so every viewer reads the leader's checkout
  "file.read",
  "file.list",
  // a follower folds commits from its log; the leader's is whole
  "datastore.log",
]);

Deno.test("READ_REQUEST_TYPES: no request serve treats as a write is called a read", () => {
  for (const type of READ_REQUEST_TYPES) {
    if (FORWARDED_FOR_FRESHNESS.has(type)) continue;
    assertEquals(FOLLOWER_FORWARDED_REQUESTS.has(type), false, type);
    assertEquals(CONFIRMED_WRITE_REQUESTS.has(type), false, type);
  }
});

Deno.test("READ_REQUEST_TYPES: every request serve answers as a read is called one", () => {
  // launching an app starts a session, though any instance answers it
  const notReads = new Set(["app.launch"]);
  for (const type of FOLLOWER_READ_REQUESTS) {
    if (HOST_FOLDER_REQUESTS.has(type) || notReads.has(type)) continue;
    assert(READ_REQUEST_TYPES.has(type), type);
  }
  for (const type of FORWARDED_FOR_FRESHNESS) {
    assert(READ_REQUEST_TYPES.has(type), type);
  }
});

Deno.test("MalformedServerReplyError: a server.version reply it cannot read does not send the user to swamp version --server", () => {
  const issue = {
    code: "custom" as const,
    message: "expected string",
    path: ["version"],
    input: 1,
  };
  const version = new MalformedServerReplyError(
    "http://serve.test",
    "server.version",
    issue,
  );
  assertEquals(version.message.includes("swamp version --server"), false);
  assertStringIncludes(version.message, "run on the serve host");
  const other = new MalformedServerReplyError(
    "http://serve.test",
    "vault.get",
    issue,
  );
  assertStringIncludes(other.message, "swamp version --server");
});

Deno.test("workspaceSignInGap: names why no credential can sign in to a workspace not yet created, and is quiet when one can or none is asked", async () => {
  const configDir = await Deno.makeTempDir({ prefix: "swamp-sign-in-gap-" });
  const host = "https://host.example";
  const workspace = "https://host.example/w/edge";
  const unset = {
    SWAMP_SERVER_TOKEN: undefined,
    SWAMP_SERVER_TOKEN_FILE: undefined,
    SWAMP_SERVER_URL: undefined,
    SWAMP_SERVE_URL: undefined,
  };
  const credential = (serverUrl: string): ServerCredential => ({
    serverUrl,
    tokenName: "t",
    token: "tok",
    principalId: "p",
    obtainedAt: new Date(0).toISOString(),
  });
  const freshRepo = async () =>
    new FileServerCredentialRepository({
      configDir: await Deno.makeTempDir({ dir: configDir }),
    });
  let hostMode: string | Error = "oauth";
  try {
    const { calls } = await withMockedFetch((req) => {
      assertEquals(req.url, `${host}/auth/info`);
      if (hostMode instanceof Error) throw hostMode;
      return Response.json({ mode: hostMode });
    }, async () => {
      await withMockedEnv(unset, async () => {
        const repo = await freshRepo();
        assertStringIncludes(
          (await workspaceSignInGap(workspace, host, repo)) ?? "",
          "one sign-in to the host covers its workspaces",
        );
        await repo.save(credential(workspace));
        assertEquals(
          await workspaceSignInGap(workspace, host, repo),
          undefined,
        );
        const signedIn = await freshRepo();
        await signedIn.save(credential(host));
        assertEquals(
          await workspaceSignInGap(workspace, host, signedIn),
          undefined,
        );
        for (const answer of ["none", new Error("unreachable")]) {
          hostMode = answer;
          assertEquals(
            await workspaceSignInGap(workspace, host, await freshRepo()),
            undefined,
          );
        }
        hostMode = "oauth";
      });
      await withMockedEnv(
        { ...unset, SWAMP_SERVER_TOKEN: "env", SWAMP_SERVER_URL: host },
        async () => {
          const repo = await freshRepo();
          await repo.save(credential(host));
          assertStringIncludes(
            (await workspaceSignInGap(workspace, host, repo)) ?? "",
            "a host token from SWAMP_SERVER_TOKEN is not used to sign in to workspaces",
          );
        },
      );
      await withMockedEnv(
        { ...unset, SWAMP_SERVER_TOKEN: "env", SWAMP_SERVER_URL: workspace },
        async () => {
          assertEquals(
            await workspaceSignInGap(workspace, host, await freshRepo()),
            undefined,
          );
        },
      );
    });
    assertEquals(calls.length, 5);
  } finally {
    if (Deno.build.os === "windows") {
      await Deno.remove(configDir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(configDir, { recursive: true });
    }
  }
});

Deno.test("requireRunGcWorkflowScope: refuses a serve that would collect every workflow, and passes one that scopes", async () => {
  for (
    const [capabilities, refused] of [
      [["gate-attempt"], true],
      [undefined, true],
      [["run-gc-workflow"], false],
    ] as const
  ) {
    const server = Deno.serve(
      { port: 0, hostname: "127.0.0.1", onListen: () => {} },
      (req) => {
        const { socket, response } = Deno.upgradeWebSocket(req);
        socket.onmessage = (event) => {
          const { id, payload } = JSON.parse(event.data as string);
          assertEquals(payload, { leader: true });
          socket.send(JSON.stringify({
            type: "server.version",
            id,
            payload: {
              version: "1",
              ...(capabilities ? { capabilities } : {}),
            },
          }));
        };
        return response;
      },
    );
    try {
      const target = { server: `ws://127.0.0.1:${server.addr.port}` };
      if (refused) {
        await assertRejects(
          () => requireRunGcWorkflowScope(target),
          UserError,
          "would collect every workflow's runs",
        );
      } else {
        await requireRunGcWorkflowScope(target);
      }
    } finally {
      await server.shutdown();
    }
  }
});

Deno.test("requireDataModelType: refuses a serve that would act on the first behavior of the name, and passes one that takes the type", async () => {
  for (
    const [capabilities, refused] of [
      [["run-gc-workflow"], true],
      [undefined, true],
      [["data-model-type"], false],
    ] as const
  ) {
    const server = Deno.serve(
      { port: 0, hostname: "127.0.0.1", onListen: () => {} },
      (req) => {
        const { socket, response } = Deno.upgradeWebSocket(req);
        socket.onmessage = (event) => {
          const { id } = JSON.parse(event.data as string);
          socket.send(JSON.stringify({
            type: "server.version",
            id,
            payload: {
              version: "1",
              ...(capabilities ? { capabilities } : {}),
            },
          }));
        };
        return response;
      },
    );
    try {
      const target = { server: `ws://127.0.0.1:${server.addr.port}` };
      if (refused) {
        await assertRejects(
          () => requireDataModelType(target),
          UserError,
          "first behavior of that name",
        );
      } else {
        await requireDataModelType(target);
      }
    } finally {
      await server.shutdown();
    }
  }
});

Deno.test("describeStatuslessFailure: serve's untrusted-host 403 names the host and --trusted-hosts, not the token (swamp-club#5567)", () => {
  const message = describeStatuslessFailure(
    "ws://10.0.0.5:9090/",
    "websocket error",
    403,
    true,
    undefined,
    "untrusted host: 10.0.0.5:9090",
  );
  assertStringIncludes(message, "untrusted host: 10.0.0.5:9090");
  assertStringIncludes(message, "--trusted-hosts");
  assert(!message.includes("token"));
});

Deno.test({
  name:
    "requestServerResponse: an upgrade serve refuses as an untrusted host reports that, not a refused token (swamp-club#5567)",
  sanitizeResources: false,
  sanitizeOps: false,
  fn: async () => {
    const server = Deno.serve(
      { port: 0, hostname: "127.0.0.1", onListen: () => {} },
      (req) =>
        new Response(`Forbidden: untrusted host: ${req.headers.get("host")}`, {
          status: 403,
        }),
    );
    try {
      const error = await assertRejects(() =>
        requestServerResponse(
          { server: `http://127.0.0.1:${server.addr.port}`, token: "t" },
          { type: "doctor.datastores", payload: {} },
          z.unknown(),
        )
      );
      assertStringIncludes((error as Error).message, "untrusted host");
      assertStringIncludes((error as Error).message, "--trusted-hosts");
    } finally {
      await server.shutdown();
    }
  },
});

function partsThenReply(count: number, everyMs: number) {
  return scriptedServer((request, reply) => {
    let sent = 0;
    const tick = () => {
      if (sent < count) {
        reply({
          type: `${request.type}.part`,
          id: request.id,
          payload: { deleted: ++sent, total: count },
        });
        setTimeout(tick, everyMs);
      } else {
        reply({ type: request.type, id: request.id, payload: { ok: true } });
      }
    };
    tick();
  });
}

Deno.test({
  name:
    "requestServerResponse: with onPart, each part restarts the timeout, so a reply that keeps reporting progress past it arrives",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const server = partsThenReply(12, 50);
    const seen: unknown[] = [];
    try {
      const payload = await requestServerResponse<{ ok: boolean }>(
        {
          server: server.url,
          timeoutMs: 300,
          onPart: (part) => seen.push(part),
        },
        { type: "test.progress" },
      );
      assertEquals(payload, { ok: true });
      assertEquals(seen.length, 12);
      assertEquals(seen.at(-1), { deleted: 12, total: 12 });
    } finally {
      await server.shutdown();
    }
  },
});

Deno.test({
  name:
    "requestServerResponse: without onPart, parts do not restart the timeout",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const server = partsThenReply(12, 50);
    try {
      await assertRejects(
        () =>
          requestServerResponse(
            { server: server.url, timeoutMs: 300 },
            { type: "test.progress" },
          ),
        UserError,
        "timed out after 300ms",
      );
    } finally {
      await server.shutdown();
    }
  },
});

Deno.test("requireDecisionReceipts: refuses older servers that ignore the key", async () => {
  for (const capabilities of [[], ["decision-receipts"]]) {
    const server = Deno.serve(
      { port: 0, hostname: "127.0.0.1", onListen: () => {} },
      (req) => {
        const { socket, response } = Deno.upgradeWebSocket(req);
        socket.onmessage = (event) => {
          const { id } = JSON.parse(event.data as string);
          socket.send(JSON.stringify({
            type: "server.version",
            id,
            payload: { version: "1", capabilities },
          }));
        };
        return response;
      },
    );
    try {
      const target = { server: `ws://127.0.0.1:${server.addr.port}` };
      if (capabilities.length === 0) {
        await assertRejects(() => requireDecisionReceipts(target), UserError);
      } else {
        await requireDecisionReceipts(target);
      }
    } finally {
      await server.shutdown();
    }
  }
});

Deno.test("requireDefinitionTags: refuses a serve that would create an untagged behavior, and passes one that sets tags", async () => {
  for (
    const [capabilities, refused] of [
      [["data-model-type"], true],
      [undefined, true],
      [["definition-tags"], false],
    ] as const
  ) {
    const server = Deno.serve(
      { port: 0, hostname: "127.0.0.1", onListen: () => {} },
      (req) => {
        const { socket, response } = Deno.upgradeWebSocket(req);
        socket.onmessage = (event) => {
          const { id } = JSON.parse(event.data as string);
          socket.send(JSON.stringify({
            type: "server.version",
            id,
            payload: {
              version: "1",
              ...(capabilities ? { capabilities } : {}),
            },
          }));
        };
        return response;
      },
    );
    try {
      const target = { server: `ws://127.0.0.1:${server.addr.port}` };
      if (refused) {
        await assertRejects(
          () => requireDefinitionTags(target),
          UserError,
          "Nothing was sent",
        );
      } else {
        await requireDefinitionTags(target);
      }
    } finally {
      await server.shutdown();
    }
  }
});

const QUICK_CHECK = { pingAfterMs: 10, answerWithinMs: 200 };

/** serve on a path that stops carrying anything once `script` returns false */
const unlessSilent = (
  script: (
    request: { type: string; id: string; payload: Record<string, unknown> },
    reply: (frame: Record<string, unknown>) => void,
  ) => void | false,
) => {
  const dead = new Set<WebSocket>();
  return scriptedServer((request, reply, socket) => {
    if (dead.has(socket)) return;
    if (script(request, reply) === false) dead.add(socket);
  });
};

const runStarted = (id: string, runId: string) => ({
  type: "event",
  id,
  event: { kind: "started", runId, workflowName: "wf", seq: 3 },
});

Deno.test("remote run: a server that stops answering counts as a dropped connection, and the client reattaches after the last event it saw", async () => {
  const server = unlessSilent((request, reply) => {
    if (request.type === "workflow.run") {
      reply(runStarted(request.id, "run-s"));
      return false;
    }
    if (request.type === "run.attach") reply({ type: "done", id: request.id });
  });
  const clock = fakeRetryClock();
  try {
    const kinds = await drainRun(runWorkflowOverServer({
      server: server.url,
      headers: {},
      payload: { workflowIdOrName: "wf" },
      liveness: QUICK_CHECK,
      ...clock.options,
    }));
    assertEquals(kinds, ["started"]);
    const attach = server.received.find((r) =>
      (r as { type: string }).type === "run.attach"
    ) as { payload: { runId: string; afterSeq: number } };
    assertEquals([attach.payload.runId, attach.payload.afterSeq], ["run-s", 3]);
    assertEquals(clock.notices, [
      "Connection dropped, reconnecting for up to 120s...",
    ]);
  } finally {
    await server.shutdown();
  }
});

Deno.test("remote run: a server that stops answering before it names the run is not asked to start it again", async () => {
  const server = unlessSilent(() => false);
  try {
    await assertRejects(
      () =>
        drainRun(runWorkflowOverServer({
          server: server.url,
          headers: {},
          payload: { workflowIdOrName: "wf" },
          liveness: QUICK_CHECK,
        })),
      UserError,
      "the run may have started. Check for it with: swamp run history --server",
    );
    assertEquals(
      server.received.filter((r) =>
        (r as { type: string }).type === "workflow.run"
      ).length,
      1,
    );
  } finally {
    await server.shutdown();
  }
});

Deno.test("remote run: an older server's refusal of the ping shows it is there, so a quiet run stays on one connection", async () => {
  let pings = 0;
  const server = scriptedServer((request, reply) => {
    if (request.type === "workflow.run") {
      reply(runStarted(request.id, "run-q"));
      return;
    }
    pings++;
    reply({
      type: "error",
      id: request.id,
      error: { code: "invalid_request", message: "Invalid request: type" },
    });
    if (pings === 3) {
      const start = server.received[0] as { id: string };
      reply({ type: "done", id: start.id });
    }
  });
  try {
    const kinds = await drainRun(runWorkflowOverServer({
      server: server.url,
      headers: {},
      payload: { workflowIdOrName: "wf" },
      liveness: { pingAfterMs: 10, answerWithinMs: 30_000 },
    }));
    assertEquals(kinds, ["started"]);
    assertEquals(server.upgradeUrls.length, 1);
  } finally {
    await server.shutdown();
  }
});

Deno.test("remote run: a quiet run survives drops further apart than the reattach budget", async () => {
  let attaches = 0;
  const clock = fakeRetryClock();
  let hours = 0;
  const server = scriptedServer((request, reply, socket) => {
    if (request.type === "workflow.run") {
      reply(runStarted(request.id, "run-d"));
      socket.close();
      return;
    }
    if (request.type === "run.attach") {
      if (++attaches === 3) reply({ type: "done", id: request.id });
      return;
    }
    reply({ type: "connection.ping", id: request.id });
    hours++;
    socket.close();
  });
  try {
    await drainRun(runWorkflowOverServer({
      server: server.url,
      headers: {},
      payload: { workflowIdOrName: "wf" },
      liveness: { pingAfterMs: 10, answerWithinMs: 30_000 },
      ...clock.options,
      now: () => clock.options.now() + hours * 3_600_000,
    }));
    assertEquals(attaches, 3);
  } finally {
    await server.shutdown();
  }
});

Deno.test("remote run: a connection that attaches and drops at once still uses up the reattach budget", async () => {
  const clock = fakeRetryClock();
  const server = scriptedServer((request, reply, socket) => {
    if (request.type === "workflow.run") {
      reply(runStarted(request.id, "run-x"));
    }
    socket.close();
  });
  try {
    await assertRejects(
      () =>
        drainRun(runWorkflowOverServer({
          server: server.url,
          headers: {},
          payload: { workflowIdOrName: "wf" },
          ...clock.options,
        })),
      UserError,
      "could not reconnect within 120s",
    );
  } finally {
    await server.shutdown();
  }
});

Deno.test("remote run: a run the server no longer knows on reattach points at the run history", async () => {
  const server = scriptedServer((request, reply, socket) => {
    if (request.type === "workflow.run") {
      reply(runStarted(request.id, "run-gone"));
      socket.close();
      return;
    }
    reply({
      type: "error",
      id: request.id,
      error: {
        code: "not_found",
        message: "No active run with id 'run-gone'",
      },
    });
  });
  const clock = fakeRetryClock();
  try {
    const error = await assertRejects(
      () =>
        drainRun(runWorkflowOverServer({
          server: server.url,
          headers: {},
          payload: { workflowIdOrName: "wf" },
          ...clock.options,
        })),
      UserError,
      "Run run-gone is no longer active on the server, so its result did not arrive. Check its final status with: swamp run history --server",
    );
    assertEquals(error.code, "not_found");
  } finally {
    await server.shutdown();
  }
});

Deno.test("openServerSubscription: the events end with an error when serve stops answering", async () => {
  const server = unlessSilent((request, reply) => {
    reply({
      type: "audit.subscribe",
      id: request.id,
      payload: { subscriptionId: "sub-1" },
    });
    reply({
      type: "audit.event",
      id: "sub-1",
      payload: { event: { id: "a" } },
    });
    return false;
  });
  try {
    const subscription = await openServerSubscription(
      { server: server.url, token: undefined, liveness: QUICK_CHECK },
      { type: "audit.subscribe" },
    );
    const ids: unknown[] = [];
    await assertRejects(
      async () => {
        for await (const event of subscription.events) ids.push(event.id);
      },
      UserError,
      "The server stopped answering",
    );
    assertEquals(ids, ["a"]);
  } finally {
    await server.shutdown();
  }
});
