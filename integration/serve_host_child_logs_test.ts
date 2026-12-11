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
import { withMockedFetch } from "@swamp-club/swamp-testing";
import {
  getSwampLogger,
  initializeLogging,
} from "../src/infrastructure/logging/logger.ts";
import { childOf } from "../src/serve/host/deno_serve_process.ts";
import type {
  ChildOutputLine,
  ChildOutputSink,
} from "../src/serve/host/serve_process.ts";

const LISTENING =
  '{"status":"listening","host":"127.0.0.1","port":41001,"authMode":"token"}';

async function capturing(
  options: { jsonMode: boolean; jsonLogLines: boolean },
  fn: () => void | Promise<void>,
): Promise<string[]> {
  const lines: string[] = [];
  const original = {
    log: console.log,
    info: console.info,
    warn: console.warn,
    error: console.error,
  };
  const push = (...args: unknown[]) => {
    lines.push(args.map(String).join(" "));
  };
  Object.assign(console, { log: push, info: push, warn: push, error: push });
  try {
    await initializeLogging({
      ...options,
      _reset: true,
      _logsConfig: { exporterKind: "none" },
    });
    await fn();
  } finally {
    Object.assign(console, original);
  }
  return lines;
}

async function childStdout(): Promise<string[]> {
  const serve = { jsonMode: true, jsonLogLines: true };
  const early = await capturing(serve, () => {
    getSwampLogger(["serve"]).warn`before listening`;
  });
  const late = await capturing(serve, () => {
    getSwampLogger(["serve", "auth"])
      .error("could not reach {root}", { root: "http://127.0.0.1:9" });
    getSwampLogger(["serve"]).info`Startup complete`;
  });
  return [...early, LISTENING, '{"status":"stopping"}', ...late];
}

function fakeProcess(
  stdout: ReadableStream<Uint8Array>,
  stderr: ReadableStream<Uint8Array>,
): Parameters<typeof childOf>[0] {
  return {
    stdin: new WritableStream(),
    stdout: stdout as unknown as Deno.ChildProcess["stdout"],
    stderr: stderr as unknown as Deno.ChildProcess["stderr"],
    status: Promise.resolve({ success: false, code: 1, signal: null }),
    kill() {},
  };
}

/** a child that writes these and exits 1 */
async function runChild(
  stdout: readonly string[],
  stderr: readonly string[],
  output?: ChildOutputSink,
) {
  const bytes = (lines: readonly string[]) =>
    ReadableStream.from([
      new TextEncoder().encode(lines.map((line) => `${line}\n`).join("")),
    ]);
  const { result } = await withMockedFetch(
    () => new Response("not ready", { status: 503 }),
    async () => {
      const child = childOf(
        fakeProcess(bytes(stdout), bytes(stderr)),
        "workspace:edge",
        output,
      );
      const listened = await child.listening;
      const exit = await child.exited;
      await child.release();
      return { listened, exit };
    },
  );
  return result;
}

Deno.test("serve host child logs: a JSON host logs each of a child's records at its level, tagged with its serve", async () => {
  const stdout = await childStdout();
  const host = await capturing(
    { jsonMode: true, jsonLogLines: true },
    async () => {
      const { listened, exit } = await runChild(stdout, ["crashed"]);
      assertEquals(listened, { port: 41_001, authMode: "token" });
      assertEquals(exit, { code: 1, stderrTail: ["crashed"] });
    },
  );
  const records = host.map((line) => JSON.parse(line));
  assertEquals(
    records.filter((r) => r.category === "serve.host.child.record")
      .map((r) => [r.level, r.message]),
    [
      ["warning", '"workspace:edge": "before listening"'],
      [
        "error",
        `"workspace:edge": 'could not reach "http://127.0.0.1:9"'`,
      ],
      ["info", '"workspace:edge": "Startup complete"'],
    ],
  );
  assertEquals(
    records.filter((r) => r.category === "serve.host.child")
      .map((r) => r.message),
    ['"workspace:edge": "crashed"'],
  );
});

Deno.test("serve host child logs: a log-mode host logs a child's records too", async () => {
  const stdout = await childStdout();
  const host = await capturing(
    { jsonMode: false, jsonLogLines: false },
    async () => {
      await runChild(stdout, []);
    },
  );
  for (
    const [level, said] of [
      ["WRN", "before listening"],
      ["ERR", "could not reach"],
      ["INF", "Startup complete"],
    ]
  ) {
    assert(
      host.some((line) =>
        line.includes(`[${level}]`) && line.includes("workspace:edge") &&
        line.includes(said)
      ),
      `${said} at ${level} is not in ${host.join("\n")}`,
    );
  }
});

Deno.test("serve host child logs: an exit waits for the records a child wrote last", async () => {
  const [last] = (await childStdout()).slice(-1);
  const encoder = new TextEncoder();
  const stdout = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode(`${LISTENING}\n`));
      // arrives after the exit status and the end of stderr
      setTimeout(() => {
        controller.enqueue(encoder.encode(`${last}\n`));
        controller.close();
      }, 50);
    },
  });
  let atExit: string[] = [];
  const lines: string[] = [];
  const host = await capturing(
    { jsonMode: true, jsonLogLines: true },
    async () => {
      const log = console.log;
      console.log = (line: string) => {
        lines.push(line);
        log(line);
      };
      await withMockedFetch(
        () => new Response("not ready", { status: 503 }),
        async () => {
          const child = childOf(
            fakeProcess(stdout, ReadableStream.from([])),
            "workspace:edge",
          );
          await child.exited;
          atExit = [...lines];
          await child.release();
        },
      );
    },
  );
  assertEquals(atExit.length, 1);
  assertEquals(atExit, host);
});

Deno.test("serve host child logs: a child's records and stderr lines also reach its output, at the levels the host logs them", async () => {
  const stdout = await childStdout();
  const lines: ChildOutputLine[] = [];
  await capturing({ jsonMode: true, jsonLogLines: true }, async () => {
    await runChild(stdout, ["crashed", "  "], (line) => lines.push(line));
  });
  assertEquals(
    lines.filter((l) => l.source === "record").map((l) => [
      l.level,
      l.message,
    ]),
    [
      ["warning", "before listening"],
      ["error", 'could not reach "http://127.0.0.1:9"'],
      ["info", "Startup complete"],
    ],
  );
  assertEquals(lines.filter((l) => l.source === "stderr"), [
    { source: "stderr", level: "info", message: "crashed" },
  ]);
});
