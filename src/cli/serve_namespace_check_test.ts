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
import { assertEquals, assertRejects, assertStringIncludes } from "@std/assert";
import {
  type RequestResponseOptions,
  requestServerResponse,
  resetMarkerServerAddress,
  resetRemoteIndicatorMode,
  runWorkflowOverServer,
  setCheckoutNamespace,
  setMarkerServerAddress,
  setRemoteIndicatorMode,
  streamServerResponse,
} from "./remote_run.ts";
import { UserError } from "../domain/errors.ts";
import { withMockedEnv } from "../infrastructure/persistence/path_test_helpers.ts";
import { HOST_FOLDER_REQUESTS } from "../serve/follower_requests.ts";

interface Setup {
  /** how the server was chosen; the marker when unset */
  chosenBy?: "flag" | "variable";
  json?: boolean;
  checkout?: string | undefined;
  /** the payload of serve's server.version reply, or an error to answer it with */
  version?: Record<string, unknown> | "refused";
  /** called instead of answering the first server.version request */
  onFirstAsk?: () => void;
}

interface Heard {
  /** the options of a request to the serve */
  readonly target: RequestResponseOptions;
  /** the request types the server received, in order */
  readonly requests: string[];
  readonly stderr: string[];
  setup: Setup;
}

/** opens once onopen is assigned, and gives each message to `answer` */
function inMemorySocket(
  answer: (
    request: { type: string; id: string },
  ) => Record<string, unknown> | undefined,
): WebSocket {
  let onopen: (() => void) | null = null;
  const socket = {
    binaryType: "blob",
    readyState: WebSocket.OPEN,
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
      const reply = answer(JSON.parse(data));
      if (reply === undefined) return;
      queueMicrotask(() => socket.onmessage?.({ data: JSON.stringify(reply) }));
    },
    close() {},
  };
  return socket as unknown as WebSocket;
}

/** a serve in team-b and a checkout in team-a, unless the setup says otherwise */
async function withServe(
  setup: Setup,
  fn: (heard: Heard) => Promise<void>,
): Promise<void> {
  const requests: string[] = [];
  const stderr: string[] = [];
  const heard = { requests, stderr, setup } as Heard;
  const answer = (
    { type, id }: { type: string; id: string },
  ): Record<string, unknown> | undefined => {
    requests.push(type);
    const {
      onFirstAsk,
      version = { version: "1", namespace: "team-b" },
    } = heard.setup;
    if (type === "workflow.run") {
      return { type: "error", id, error: { code: "ran", message: "ran" } };
    }
    if (type !== "server.version") return { type, id, payload: { done: true } };
    if (onFirstAsk && requests.length === 1) return void onFirstAsk();
    return version === "refused"
      ? { type: "error", id, error: { code: "forbidden", message: "no" } }
      : { type, id, payload: version };
  };
  const target = {
    server: "ws://serve.test",
    createSocket: () => inMemorySocket(answer),
    fetch: () => Promise.resolve(new Response(null, { status: 404 })),
  };
  const originalError = console.error;
  try {
    console.error = (...args: unknown[]) => stderr.push(args.join(" "));
    await withMockedEnv({
      SWAMP_SERVE_URL: setup.chosenBy === "variable"
        ? target.server
        : undefined,
      SWAMP_SERVER_URL: undefined,
      SWAMP_PROFILE: undefined,
    }, async () => {
      setMarkerServerAddress(target.server);
      setRemoteIndicatorMode(
        setup.json ? "json" : "log",
        setup.chosenBy === "flag",
      );
      const checkout = "checkout" in setup ? setup.checkout : "team-a";
      setCheckoutNamespace(
        checkout === undefined ? undefined : () => Promise.resolve(checkout),
      );
      await fn(Object.assign(heard, { target }));
    });
  } finally {
    console.error = originalError;
    setCheckoutNamespace(undefined);
    resetRemoteIndicatorMode();
    resetMarkerServerAddress();
  }
}

const ask = (target: RequestResponseOptions, type = "data.list") =>
  requestServerResponse(target, { type });

const notes = (stderr: string[]) =>
  stderr.filter((line) => line.startsWith("Runs on"));

const WRONG = "This checkout is set to namespace team-a";

Deno.test("checkServeNamespace: a checkout whose serverAddress names a serve of another namespace is refused before anything is sent", async () => {
  await withServe({}, async ({ target, requests, stderr }) => {
    for (const type of ["data.list", "model.create"]) {
      const error = await assertRejects(
        () => ask(target, type),
        UserError,
        WRONG,
      );
      assertStringIncludes(error.message, "Nothing was changed.");
      assertEquals(error.code, "serve_namespace_mismatch");
    }
    await assertRejects(
      async () => {
        const stream = streamServerResponse(target, {
          type: "data.list",
        });
        for await (const _ of stream) { /* refused */ }
      },
      UserError,
      WRONG,
    );
    await assertRejects(
      async () => {
        const run = runWorkflowOverServer({
          server: target.server,
          createSocket: target.createSocket,
          payload: { workflowIdOrName: "w" },
        });
        for await (const _ of run) { /* refused */ }
      },
      UserError,
      WRONG,
    );
    assertEquals(new Set(requests), new Set(["server.version"]));
    assertEquals(notes(stderr), []);
  });
});

Deno.test("checkServeNamespace: a server the user named runs the command, with one line per server", async () => {
  for (const chosenBy of ["flag", "variable"] as const) {
    await withServe({ chosenBy }, async ({ target, requests, stderr }) => {
      await ask(target);
      await ask(target);
      assertEquals(requests, ["server.version", "data.list", "data.list"]);
      assertEquals(notes(stderr).length, 1);
      assertStringIncludes(notes(stderr)[0], "in namespace team-b");
    });
  }
});

Deno.test("checkServeNamespace: --json leaves the line out and still refuses", async () => {
  await withServe({ chosenBy: "flag", json: true }, async (heard) => {
    await ask(heard.target);
    assertEquals(notes(heard.stderr), []);
  });
  await withServe({ json: true }, async ({ target }) => {
    await assertRejects(() => ask(target), UserError, WRONG);
  });
});

Deno.test("checkServeNamespace: the same namespace, or a serve that does not name its own, runs without a word", async () => {
  for (
    const version of [{ version: "1", namespace: "team-a" }, { version: "1" }]
  ) {
    await withServe({ version }, async ({ target, requests, stderr }) => {
      await ask(target);
      assertEquals(requests, ["server.version", "data.list"]);
      assertEquals(notes(stderr), []);
    });
  }
});

Deno.test("checkServeNamespace: a checkout without a namespace never asks", async () => {
  await withServe({ checkout: undefined }, async ({ target, requests }) => {
    await ask(target);
    assertEquals(requests, ["data.list"]);
  });
});

Deno.test("checkServeNamespace: server.version and a host's own requests are not checked", async () => {
  await withServe({}, async ({ target, requests }) => {
    const types = ["server.version", ...HOST_FOLDER_REQUESTS];
    for (const type of types) await ask(target, type);
    assertEquals(requests, types);
  });
});

Deno.test("checkServeNamespace: when serve will not answer, the checkout's own server fails the command and one the user named runs it", async () => {
  await withServe({ version: "refused" }, async (heard) => {
    await assertRejects(() => ask(heard.target));
    assertEquals(heard.requests, ["server.version"]);
    // a failed check is asked again rather than remembered
    heard.setup = { version: { version: "1", namespace: "team-a" } };
    await ask(heard.target);
    assertEquals(heard.requests.at(-1), "data.list");
  });
  await withServe({ chosenBy: "flag", version: "refused" }, async (heard) => {
    await ask(heard.target);
    assertEquals(heard.requests, ["server.version", "data.list"]);
  });
});

Deno.test("checkServeNamespace: a caller that gives up does not fail another waiting on the same question", async () => {
  for (const chosenBy of [undefined, "flag"] as const) {
    const first = new AbortController();
    const setup: Setup = {
      chosenBy,
      version: { version: "1", namespace: "team-a" },
      onFirstAsk: () => first.abort(),
    };
    await withServe(setup, async ({ target, requests }) => {
      const gaveUp = assertRejects(() =>
        requestServerResponse({ ...target, signal: first.signal }, {
          type: "data.list",
        })
      );
      await Promise.all([gaveUp, ask(target, "model.search")]);
      assertEquals(requests, [
        "server.version",
        "server.version",
        "model.search",
      ]);
    });
  }
});

Deno.test("checkServeNamespace: case and spaces around a namespace make no difference", async () => {
  await withServe({ checkout: " Team-B " }, async ({ target, stderr }) => {
    await ask(target);
    assertEquals(notes(stderr), []);
  });
});
