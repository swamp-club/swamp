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

import { assertEquals, assertStringIncludes } from "@std/assert";
import { Command } from "@cliffy/command";
import { configure } from "@logtape/logtape";
import { initializeLogging } from "../../infrastructure/logging/logger.ts";

await initializeLogging({});

Deno.test("dataPruneCommand - has correct name", async () => {
  const { dataPruneCommand } = await import("./data_prune.ts");
  assertEquals(dataPruneCommand.getName(), "prune");
});

Deno.test("dataPruneCommand - description mentions orphaned data", async () => {
  const { dataPruneCommand } = await import("./data_prune.ts");
  const description = dataPruneCommand.getDescription().toLowerCase();
  assertStringIncludes(description, "orphaned");
});

Deno.test("dataPruneCommand - description distinguishes it from gc", async () => {
  const { dataPruneCommand } = await import("./data_prune.ts");
  const description = dataPruneCommand.getDescription().toLowerCase();
  assertStringIncludes(description, "gc");
});

Deno.test("dataPruneCommand - has repo-dir option", async () => {
  const { dataPruneCommand } = await import("./data_prune.ts");
  const options = dataPruneCommand.getOptions();
  const repoDir = options.find((opt) => opt.name === "repo-dir");
  assertEquals(repoDir !== undefined, true);
});

Deno.test("dataPruneCommand - has dry-run option", async () => {
  const { dataPruneCommand } = await import("./data_prune.ts");
  const options = dataPruneCommand.getOptions();
  const dryRun = options.find((opt) => opt.name === "dry-run");
  assertEquals(dryRun !== undefined, true);
});

Deno.test("dataPruneCommand - has force option", async () => {
  const { dataPruneCommand } = await import("./data_prune.ts");
  const options = dataPruneCommand.getOptions();
  const force = options.find((opt) => opt.name === "force");
  assertEquals(force !== undefined, true);
});

Deno.test("dataPruneCommand - help text includes a --json non-interactive example", async () => {
  const { dataPruneCommand } = await import("./data_prune.ts");
  const examples = dataPruneCommand.getExamples().map((e) => e.description);
  const hasJsonExample = examples.some((d) => d.toLowerCase().includes("json"));
  assertEquals(hasJsonExample, true, `examples were: ${examples.join(" | ")}`);
});

Deno.test("data command registers the prune subcommand", async () => {
  await import("../../domain/models/models.ts");
  const { createDataCommand } = await import("./data.ts");
  const dataCommand = await createDataCommand();
  const prune = dataCommand.getCommand("prune");
  assertEquals(prune !== undefined, true);
});

Deno.test("dataPruneCommand - a server that does not say what it left out is warned about, one that does is not (swamp-club#6615)", async () => {
  const { dataPruneCommand } = await import("./data_prune.ts");
  const pruneAgainst = async (reply: Record<string, unknown>) => {
    const server = Deno.serve(
      { port: 0, hostname: "127.0.0.1", onListen: () => {} },
      (req) => {
        const { socket, response } = Deno.upgradeWebSocket(req);
        socket.onmessage = (event) => {
          const { type, id } = JSON.parse(event.data as string);
          const payload = {
            data: {
              modelsReclaimed: 1,
              dataEntriesReclaimed: 1,
              versionsDeleted: 1,
              bytesReclaimed: 1,
              dryRun: false,
              reclaimedModels: [],
              walPagesTotal: 0,
              walPagesCheckpointed: 0,
              ...reply,
            },
          };
          socket.send(JSON.stringify({ type, id, payload }));
        };
        return response;
      },
    );
    const logs: string[] = [];
    await configure({
      sinks: { capture: ({ message }) => logs.push(message.join("")) },
      loggers: [
        { category: [], lowestLevel: "warning", sinks: ["capture"] },
        { category: ["logtape", "meta"], lowestLevel: "fatal", sinks: [] },
      ],
      reset: true,
    });
    const originalLog = console.log;
    console.log = () => {};
    try {
      await new Command()
        .globalOption("--json", "JSON output")
        .command("prune", dataPruneCommand)
        .parse([
          "prune",
          "--json",
          "--server",
          `ws://127.0.0.1:${server.addr.port}`,
          "--token",
          "test.token",
        ]);
    } finally {
      console.log = originalLog;
      await initializeLogging({ _reset: true });
      await server.shutdown();
    }
    return logs.join("\n").includes("does not tell whose data it prunes");
  };
  assertEquals(await pruneAgainst({}), true);
  assertEquals(await pruneAgainst({ leftOut: [] }), false);
});

Deno.test("dataPruneCommand - --include-others says it takes only data in the datastore (swamp-club#6615)", async () => {
  const { dataPruneCommand } = await import("./data_prune.ts");
  const option = dataPruneCommand.getOptions().find(({ name }) =>
    name === "include-others"
  );
  assertStringIncludes(
    option!.description,
    "data in the datastore whose behavior this checkout had refused",
  );
});
