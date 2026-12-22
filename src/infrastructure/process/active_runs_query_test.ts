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

import { assertEquals } from "@std/assert";
import { withMockedCommand } from "@swamp-club/swamp-testing";
import { createActiveRunsQuery } from "./active_runs_query.ts";

const SWAMP = "/opt/swamp/bin/swamp";
const NOW = Date.parse("2026-12-22T10:00:00.000Z");
const RUNNING = {
  runKind: "model_method",
  modelType: "@swamp/agent-sessions",
  methodName: "import",
  workflowName: null,
  status: "running",
  stale: false,
  startedAt: "2026-12-22T09:59:30.000Z",
};

Deno.test("createActiveRunsQuery: asks this binary for the workspace's active runs", async () => {
  let seen: string[] = [];
  const query = createActiveRunsQuery(SWAMP, () => NOW);
  const { result } = await withMockedCommand(
    (cmd, args) => {
      seen = [cmd, ...args];
      return Promise.resolve({
        stdout: JSON.stringify({ runs: [RUNNING] }),
        stderr: "",
        code: 0,
      });
    },
    () => query.runs("/ws/one"),
  );
  assertEquals(seen, [
    SWAMP,
    "run",
    "history",
    "--active",
    "--json",
    "--no-telemetry",
    "--repo-dir",
    "/ws/one",
  ]);
  assertEquals(result, [{
    runKind: "model_method",
    modelType: "@swamp/agent-sessions",
    methodName: "import",
    workflowName: null,
    elapsedMs: 30_000,
  }]);
  await query.close();
});

Deno.test("createActiveRunsQuery: a failed or unreadable answer reads as nothing running", async () => {
  for (const [stdout, code] of [["", 1], ["not json", 0]] as const) {
    const query = createActiveRunsQuery(SWAMP, () => NOW);
    const { result } = await withMockedCommand(
      () => Promise.resolve({ stdout, stderr: "", code }),
      () => query.runs("/ws/one"),
    );
    assertEquals(result, [], `${stdout} ${code}`);
  }
});

Deno.test("createActiveRunsQuery: asks within a couple of seconds share one query", async () => {
  let clock = NOW;
  let calls = 0;
  const query = createActiveRunsQuery(SWAMP, () => clock);
  await withMockedCommand(
    () => {
      calls++;
      return Promise.resolve({ stdout: '{"runs":[]}', stderr: "", code: 0 });
    },
    async () => {
      await query.runs("/ws/one");
      await query.runs("/ws/one");
      clock += 5_000;
      await query.runs("/ws/one");
    },
  );
  assertEquals(calls, 2);
});

Deno.test("createActiveRunsQuery: under deno run there is no swamp binary, so nothing runs", async () => {
  let calls = 0;
  const { result } = await withMockedCommand(
    () => {
      calls++;
      return Promise.resolve({ stdout: "", stderr: "", code: 0 });
    },
    () => createActiveRunsQuery("/usr/local/bin/deno").runs("/ws/one"),
  );
  assertEquals(result, []);
  assertEquals(calls, 0);
});

Deno.test("createActiveRunsQuery: a kept answer is timed when it is asked for, so it still counts up", async () => {
  let clock = NOW;
  let calls = 0;
  const query = createActiveRunsQuery(SWAMP, () => clock);
  await withMockedCommand(
    () => {
      calls++;
      return Promise.resolve({
        stdout: JSON.stringify({ runs: [RUNNING] }),
        stderr: "",
        code: 0,
      });
    },
    async () => {
      assertEquals((await query.runs("/ws/one"))[0].elapsedMs, 30_000);
      clock += 3_000;
      assertEquals((await query.runs("/ws/one"))[0].elapsedMs, 33_000);
    },
  );
  assertEquals(calls, 1);
});
