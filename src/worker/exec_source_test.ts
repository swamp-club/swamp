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
import { waitFor, withMockedFetch } from "@swamp-club/swamp-testing";
import type { EmitEventParams } from "../domain/remote/protocol.ts";
import { RpcChannel } from "../domain/remote/rpc_channel.ts";
import {
  createStdioReader,
  StdioTransport,
} from "../domain/remote/stdio_transport.ts";
import { runSourceRunner, type SourceRunnerOptions } from "./exec_source.ts";
import {
  EVENT_TOO_LARGE_PROBLEM,
  SOURCE_EMIT,
  SOURCE_ENDED,
  SOURCE_STOP,
} from "./runner_protocol.ts";

type Emitted = EmitEventParams["emitted"];

interface Runner {
  readonly channel: RpcChannel;
  readonly emitted: Emitted[];
  readonly result: () => unknown;
  readonly done: Promise<void>;
  closeStdin(): Promise<void>;
}

/** runs the runner in process against a data plane that serves `run`'s source */
async function withRunner(
  run: string,
  fn: (runner: Runner) => Promise<void>,
  options: SourceRunnerOptions & {
    type?: string;
    onEmit?: (emitted: Emitted) => Promise<unknown>;
  } = {},
): Promise<void> {
  const cacheDirPath = await Deno.makeTempDir({ prefix: "swamp-source-run-" });
  const type = options.type ?? "@acme/fake";
  const bundle = `export const eventSource = {
    type: "@acme/fake", name: "Fake", description: "",
    create: (config) => ({ run: async ({ emit, signal }) => { ${run} } }),
  };`;
  const stdin = new TransformStream<Uint8Array, Uint8Array>();
  let output!: ReadableStreamDefaultController<Uint8Array>;
  const readable = new ReadableStream<Uint8Array>({
    start(controller) {
      output = controller;
    },
  });
  const stdout = new WritableStream<Uint8Array>({
    write: (chunk) => output.enqueue(chunk),
  });
  const transport = new StdioTransport(stdin.writable);
  const channel = new RpcChannel(transport);
  const emitted: Emitted[] = [];
  let result: unknown;
  channel.register(SOURCE_EMIT, (params) => {
    emitted.push(params as Emitted);
    return options.onEmit?.(params as Emitted) ?? Promise.resolve({});
  });
  const read = createStdioReader(readable, (data) => {
    const frame = JSON.parse(data);
    if (frame.type === SOURCE_ENDED) result = frame.result;
    else channel.handleParsed(frame);
  }, () => {});
  transport.send(JSON.stringify({
    source: "orders",
    type,
    bundleFingerprint: "f",
    credential: "cred",
    dataPlaneUrl: "http://serve.test",
    cacheDirPath,
  }));
  let closed = false;
  const closeStdin = async () => {
    if (closed) return;
    closed = true;
    transport.close();
    await stdin.writable.close().catch(() => {});
  };
  try {
    await withMockedFetch((request) => {
      const { pathname } = new URL(request.url);
      if (pathname === "/bundle/f") return new Response(bundle);
      if (pathname === "/bundle/f/files") {
        return Response.json({ files: [], executables: [], withheld: [] });
      }
      return Response.json({
        config: { password: "zq-secret" },
        secrets: ["zq-secret"],
      });
    }, async () => {
      const done = runSourceRunner(stdin.readable, stdout, options);
      await fn({ channel, emitted, result: () => result, done, closeStdin });
    });
  } finally {
    channel.close();
    await closeStdin();
    output.close();
    await read;
    await Deno.remove(cacheDirPath, { recursive: true }).catch(() => {});
  }
}

Deno.test("runSourceRunner: hands create the config and reports a run that returned", async () => {
  await withRunner(
    "await emit({ id: config.password, body: 1, extra: 2 });",
    async ({ done, emitted, result }) => {
      await done;
      await waitFor(() => result() !== undefined, "a result");
      assertEquals(emitted, [{ event: { id: "zq-secret", body: 1 } }]);
      assertEquals(result(), { status: "returned" });
    },
  );
});

Deno.test("runSourceRunner: an error is reported without the config's secrets, thrown or left unhandled", async () => {
  for (
    const run of [
      "throw new Error('no login with ' + config.password);",
      "Promise.reject(new Error('no login with ' + config.password)); await new Promise(() => {});",
    ]
  ) {
    await withRunner(run, async ({ done, result }) => {
      await done;
      await waitFor(() => result() !== undefined, "a result");
      assertEquals(result(), { status: "failed", error: "no login with ***" });
    });
  }
});

Deno.test("runSourceRunner: reports an error that asks not to start the source again", async () => {
  await withRunner(
    "throw Object.assign(new Error('no ' + config.password), { stopSource: true });",
    async ({ done, result }) => {
      await done;
      await waitFor(() => result() !== undefined, "a result");
      assertEquals(result(), { status: "failed", error: "no ***", stop: true });
    },
  );
});

Deno.test("runSourceRunner: refuses a bundle that exports another type", async () => {
  await withRunner("", async ({ done, result }) => {
    await done;
    await waitFor(() => result() !== undefined, "a result");
    assertEquals(result(), {
      status: "failed",
      error: "the bundle does not export event source '@acme/other'",
    });
  }, { type: "@acme/other" });
});

Deno.test("runSourceRunner: an emit that outlasts the channel's call timeout still resolves", async () => {
  const taken = Promise.withResolvers<unknown>();
  await withRunner(
    "await emit({ id: '1', body: 1 }); await emit({ id: '2', body: 1 });",
    async ({ done, emitted }) => {
      await waitFor(() => emitted.length === 1, "an emit");
      // set after the emit's own timer would have been, and for longer
      await new Promise((resolve) => setTimeout(resolve, 30));
      taken.resolve({});
      await done;
      assertEquals(emitted.length, 2);
    },
    { channel: { callTimeoutMs: 1 }, onEmit: () => taken.promise },
  );
});

Deno.test("runSourceRunner: an event over the frame limit is reported as refused, with its id cut", async () => {
  await withRunner(
    "await emit({ id: 'big', body: 'x'.repeat(4000) }).catch(() => {});" +
      "await emit({ id: 'y'.repeat(4000), body: 1 }).catch(() => {});",
    async ({ done, emitted }) => {
      await done;
      assertEquals(emitted[0], {
        refused: { id: "big", problem: EVENT_TOO_LARGE_PROBLEM },
      });
      const [, long] = emitted;
      assert("refused" in long && long.refused.id.length === 1024);
    },
    { channel: { maxFrameBytes: 3000 } },
  );
});

Deno.test("runSourceRunner: a second emit is refused while one is pending, and a stop rejects the pending one", async () => {
  await withRunner(
    `const first = emit({ id: "1", body: 1 }).catch((e) => e.message);
     const second = await emit({ id: "2", body: 1 }).catch((e) => e.message);
     throw new Error(second + " / " + await first + " / " + signal.aborted);`,
    async ({ channel, done, emitted, result }) => {
      await waitFor(() => emitted.length === 1, "an emit");
      await channel.call(SOURCE_STOP, {});
      await done;
      await waitFor(() => result() !== undefined, "a result");
      assertEquals(emitted.length, 1);
      assertEquals(result(), {
        status: "failed",
        error: "emit was called while an earlier emit is still pending / " +
          "the source was stopped before the event was delivered / true",
      });
    },
    { onEmit: () => new Promise(() => {}) },
  );
});

Deno.test("runSourceRunner: a worker that is gone stops the source, and ends the process of one that stays", async () => {
  const exits: number[] = [];
  await withRunner(
    `await emit({ id: "1", body: 1 });
     await new Promise((resolve) => {
       globalThis[config.password] = resolve;
     });`,
    async ({ closeStdin, done, emitted }) => {
      await waitFor(() => emitted.length === 1, "an emit");
      await closeStdin();
      await waitFor(() => exits.length === 1, "an exit");
      const slots = globalThis as unknown as Record<string, () => void>;
      await waitFor(() => slots["zq-secret"] !== undefined, "running");
      slots["zq-secret"]();
      delete slots["zq-secret"];
      await done;
    },
    { graceMs: 5, exit: (code) => exits.push(code) },
  );
  assertEquals(exits, [1]);
});
