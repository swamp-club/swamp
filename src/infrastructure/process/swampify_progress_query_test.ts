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
import { waitFor, withMockedCommand } from "@swamp-club/swamp-testing";
import { createWorkspaceActivityQuery } from "./swampify_progress_query.ts";

const SWAMP = "/opt/swamp/bin/swamp";

Deno.test("createWorkspaceActivityQuery: returns the rows the query prints, and drops anything else", async () => {
  const { result: rows } = await withMockedCommand(
    () =>
      Promise.resolve({
        stdout: JSON.stringify({
          results: [
            {
              name: "swampify-offer",
              modelName: "swampify",
              tags: {},
              content: { state: "offered" },
            },
            "not a row",
            { name: "missing owner" },
          ],
        }),
        stderr: "",
        code: 0,
      }),
    () => createWorkspaceActivityQuery(SWAMP).rows("/ws/one"),
  );
  assertEquals(rows, [
    {
      name: "swampify-offer",
      modelName: "swampify",
      tags: {},
      content: { state: "offered" },
    },
  ]);
});

Deno.test("createWorkspaceActivityQuery: a failed or unreadable query reads as nothing", async () => {
  for (const [stdout, code] of [["", 1], ["not json", 0], ["{}", 0]] as const) {
    const { result: rows } = await withMockedCommand(
      () => Promise.resolve({ stdout, stderr: "", code }),
      () => createWorkspaceActivityQuery(SWAMP).rows("/ws/one"),
    );
    assertEquals(rows, [], `${stdout} ${code}`);
  }
});

Deno.test("createWorkspaceActivityQuery: polls within a few seconds share one query per workspace", async () => {
  let calls = 0;
  const query = createWorkspaceActivityQuery(SWAMP);
  await withMockedCommand(
    (_cmd, args) => {
      calls++;
      assertEquals(args.slice(0, 2), ["data", "query"]);
      return Promise.resolve({ stdout: '{"results":[]}', stderr: "", code: 0 });
    },
    async () => {
      await query.rows("/ws/one");
      await query.rows("/ws/one");
      await query.rows("/ws/two");
    },
  );
  assertEquals(calls, 2);
});

Deno.test("createWorkspaceActivityQuery: under deno run there is no swamp binary, so nothing runs", async () => {
  let calls = 0;
  const { result: rows } = await withMockedCommand(
    () => {
      calls++;
      return Promise.resolve({ stdout: "", stderr: "", code: 0 });
    },
    () => createWorkspaceActivityQuery("/usr/local/bin/deno").rows("/ws/one"),
  );
  assertEquals(rows, []);
  assertEquals(calls, 0);
});

Deno.test("createWorkspaceActivityQuery: a query still running is shared, never started twice", async () => {
  let calls = 0;
  let release = () => {};
  const gate = new Promise<void>((resolve) => release = resolve);
  const query = createWorkspaceActivityQuery(SWAMP);
  await withMockedCommand(
    async () => {
      calls++;
      await gate;
      return { stdout: '{"results":[]}', stderr: "", code: 0 };
    },
    async () => {
      const first = query.rows("/ws/one");
      const second = query.rows("/ws/one");
      release();
      await Promise.all([first, second]);
    },
  );
  assertEquals(calls, 1);
});

const ROW = {
  name: "swampify-offer",
  modelName: "swampify",
  tags: {},
  content: { state: "offered" },
};
const printed = (rows: unknown[]) => ({
  stdout: JSON.stringify({ results: rows }),
  stderr: "",
  code: 0,
});

Deno.test("createWorkspaceActivityQuery: a long-lived reader gets the last rows at once while a slow refresh runs", async () => {
  let clock = 0;
  let calls = 0;
  let release = () => {};
  const query = createWorkspaceActivityQuery(SWAMP, {
    firstWaitMs: 50,
    now: () => clock,
  });
  await withMockedCommand(
    async () => {
      calls++;
      if (calls === 2) {
        await new Promise<void>((resolve) => release = resolve);
        return printed([]);
      }
      return printed([ROW]);
    },
    async () => {
      assertEquals(await query.rows("/ws/one"), [ROW]);
      clock = 60_000;
      // stale: the slow refresh starts, the last rows come back at once
      assertEquals(await query.rows("/ws/one"), [ROW]);
      assertEquals(await query.rows("/ws/one"), [ROW]);
      assertEquals(calls, 2);
      release();
      await query.close();
    },
  );
});

Deno.test("createWorkspaceActivityQuery: a first read waits only a moment for a slow query, and a later read gets its rows", async () => {
  let release = () => {};
  const gate = new Promise<void>((resolve) => release = resolve);
  const query = createWorkspaceActivityQuery(SWAMP, { firstWaitMs: 10 });
  await withMockedCommand(
    async () => {
      await gate;
      return printed([ROW]);
    },
    async () => {
      assertEquals(await query.rows("/ws/one"), []);
      release();
      await waitFor(
        async () => (await query.rows("/ws/one")).length === 1,
        "the refresh's rows to arrive",
      );
      await query.close();
    },
  );
});

Deno.test("createWorkspaceActivityQuery: a failed refresh keeps the rows read before it", async () => {
  let clock = 0;
  let fail = false;
  const query = createWorkspaceActivityQuery(SWAMP, { now: () => clock });
  await withMockedCommand(
    () =>
      Promise.resolve(
        fail ? { stdout: "", stderr: "", code: 1 } : printed([ROW]),
      ),
    async () => {
      assertEquals(await query.rows("/ws/one"), [ROW]);
      clock = 60_000;
      fail = true;
      assertEquals(await query.rows("/ws/one"), [ROW]);
    },
  );
});

Deno.test("createWorkspaceActivityQuery: close waits for a running query, and nothing runs after it", async () => {
  let calls = 0;
  let release = () => {};
  const query = createWorkspaceActivityQuery(SWAMP, { firstWaitMs: 10 });
  await withMockedCommand(
    async () => {
      calls++;
      await new Promise<void>((resolve) => release = resolve);
      return printed([ROW]);
    },
    async () => {
      await query.rows("/ws/one");
      let closed = false;
      const closing = query.close().then(() => closed = true);
      await Promise.resolve();
      assertEquals(closed, false);
      release();
      await closing;
      assertEquals(await query.rows("/ws/two"), []);
    },
  );
  assertEquals(calls, 1);
});
