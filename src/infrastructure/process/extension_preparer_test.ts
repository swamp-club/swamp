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
import { createExtensionPreparer } from "./extension_preparer.ts";

const SWAMP = "/opt/swamp/bin/swamp";

function recorder(codes: { describe: number; pull: number }) {
  const calls: string[][] = [];
  const handler = (_cmd: string, args: string[]) => {
    calls.push(args);
    const code = args[0] === "behavior" ? codes.describe : codes.pull;
    return Promise.resolve({ stdout: "", stderr: "", code });
  };
  return { calls, handler };
}

Deno.test("createExtensionPreparer: a type that already loads is not pulled", async () => {
  const { calls, handler } = recorder({ describe: 0, pull: 0 });
  const { result: ready } = await withMockedCommand(
    handler,
    () => createExtensionPreparer(SWAMP)("/ws/one", "@swamp/agent-sessions"),
  );
  assertEquals(ready, true);
  assertEquals(calls.map((c) => c.slice(0, 3)), [[
    "behavior",
    "type",
    "describe",
  ]]);
});

Deno.test("createExtensionPreparer: a missing type is pulled into the workspace", async () => {
  const { calls, handler } = recorder({ describe: 1, pull: 0 });
  const { result: ready } = await withMockedCommand(
    handler,
    () => createExtensionPreparer(SWAMP)("/ws/one", "@swamp/agent-sessions"),
  );
  assertEquals(ready, true);
  assertEquals(calls.length, 2);
  assertEquals(calls[1], [
    "extension",
    "pull",
    "@swamp/agent-sessions",
    "--yes",
    "--no-telemetry",
    "--repo-dir",
    "/ws/one",
  ]);
});

Deno.test("createExtensionPreparer: a failed pull reports false, so the agent pulls instead", async () => {
  const { handler } = recorder({ describe: 1, pull: 1 });
  assertEquals(
    (await withMockedCommand(
      handler,
      () => createExtensionPreparer(SWAMP)("/ws/one", "@swamp/agent-sessions"),
    )).result,
    false,
  );
});

Deno.test("createExtensionPreparer: under deno run there is no swamp binary, so nothing runs", async () => {
  const { calls, handler } = recorder({ describe: 0, pull: 0 });
  assertEquals(
    (await withMockedCommand(
      handler,
      () =>
        createExtensionPreparer("/usr/local/bin/deno")(
          "/ws/one",
          "@swamp/agent-sessions",
        ),
    )).result,
    false,
  );
  assertEquals(calls.length, 0);
});

Deno.test("createExtensionPreparer: a second request for the same workspace joins the one running", async () => {
  let calls = 0;
  let release = () => {};
  const gate = new Promise<void>((resolve) => release = resolve);
  const prepare = createExtensionPreparer(SWAMP);
  const { result } = await withMockedCommand(
    async () => {
      calls++;
      await gate;
      return { stdout: "", stderr: "", code: 0 };
    },
    async () => {
      const first = prepare("/ws/one", "@swamp/agent-sessions");
      const second = prepare("/ws/one", "@swamp/agent-sessions");
      release();
      return await Promise.all([first, second]);
    },
  );
  assertEquals(result, [true, true]);
  assertEquals(calls, 1);
});
