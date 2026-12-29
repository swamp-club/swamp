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
import { Command } from "@cliffy/command";
import "../src/domain/models/models.ts";
import { workflowRecoverCommand } from "../src/cli/commands/workflow_recover.ts";
import { UserError } from "../src/domain/errors.ts";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";

await initializeLogging({});

async function recover(args: string[]): Promise<string[]> {
  const logs: string[] = [];
  const originalLog = console.log;
  console.log = (msg: string) => logs.push(msg);
  try {
    await new Command()
      .globalOption("--json", "JSON output")
      .command("recover", workflowRecoverCommand)
      .parse(["recover", ...args]);
    return logs;
  } finally {
    console.log = originalLog;
  }
}

function lastJson(logs: string[]): Record<string, unknown> {
  return JSON.parse(logs[logs.length - 1]) as Record<string, unknown>;
}

interface FakeServe {
  url: string;
  requests: { type: string; payload: Record<string, unknown> }[];
  shutdown: () => Promise<void>;
}

function fakeServe(reply: Record<string, unknown> | "older"): FakeServe {
  const requests: FakeServe["requests"] = [];
  const server = Deno.serve(
    { port: 0, hostname: "127.0.0.1", onListen: () => {} },
    (req) => {
      const { socket, response } = Deno.upgradeWebSocket(req);
      socket.onmessage = (message) => {
        const { type, id, payload } = JSON.parse(message.data as string);
        requests.push({ type, payload });
        socket.send(JSON.stringify(
          reply === "older"
            ? {
              type: "error",
              id,
              error: { code: "invalid_request", message: "Invalid input" },
            }
            : { type, id, payload: { data: reply } },
        ));
      };
      return response;
    },
  );
  return {
    url: `ws://127.0.0.1:${server.addr.port}`,
    requests,
    shutdown: () => server.shutdown(),
  };
}

async function recoverOver(
  serve: FakeServe,
  args: string[],
): Promise<string[]> {
  try {
    return await recover([...args, "--server", serve.url]);
  } finally {
    await serve.shutdown();
  }
}

const RUN_ID = "8603d973-24ca-4f36-9c04-7b7c39a4a41a";

Deno.test("workflow recover: --server recovers through serve and prints a resume that goes there too", async () => {
  const serve = fakeServe({
    outcome: "recovered",
    workflowName: "deploy",
    runId: RUN_ID,
    resumesOnServe: false,
  });
  const logs = await recoverOver(serve, [
    "deploy",
    "--run",
    RUN_ID,
    "--acknowledge-unknown",
    "--json",
  ]);
  const request = serve.requests.find((r) => r.type === "workflow.recover");
  assertEquals(request?.payload, {
    workflowIdOrName: "deploy",
    runId: RUN_ID,
    acknowledgeUnknown: true,
    assessOnly: false,
  });
  const result = lastJson(logs);
  assertEquals(result.recovered, true);
  assertEquals(
    result.resumeCommand,
    `swamp workflow resume deploy --run ${RUN_ID} --server ${serve.url}`,
  );
});

Deno.test("workflow recover: --server --assess-only prints serve's assessment as a local one", async () => {
  const assessment = {
    canAutoRecover: false,
    reason: "1 unknown step(s) lack guard expressions",
    guardedSteps: [],
    unguardedSteps: ["deploy"],
    runId: RUN_ID,
  };
  const reply = { outcome: "assessed", workflowName: "deploy", assessment };
  assertEquals(
    lastJson(
      await recoverOver(fakeServe(reply), [
        "deploy",
        "--assess-only",
        "--json",
      ]),
    ),
    assessment,
  );
  const text = (await recoverOver(fakeServe(reply), [
    "deploy",
    "--assess-only",
  ])).join("\n");
  assertStringIncludes(text, `Run ID: ${RUN_ID}`);
  assertStringIncludes(
    text,
    "Unguarded steps (require --acknowledge-unknown): deploy",
  );
});

Deno.test("workflow recover: --server says to upgrade a serve that does not know the request", async () => {
  await assertRejects(
    () => recoverOver(fakeServe("older"), ["deploy", "--json"]),
    UserError,
    "upgrade swamp on the server",
  );
});
