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
import { readUserLingering } from "./user_lingering.ts";

type Reply = Parameters<typeof withMockedCommand>[0];

const ignore = Deno.build.os === "windows";

async function ask(reply: Reply) {
  return await withMockedCommand(
    reply,
    () => readUserLingering({ os: "linux" }),
  );
}

Deno.test({
  name: "readUserLingering: asks loginctl about this user",
  ignore,
  fn: async () => {
    for (const [answer, lingers] of [["yes", true], ["no", false]] as const) {
      const { result, calls } = await ask(() => ({
        stdout: `Linger=${answer}\n`,
        code: 0,
      }));
      assertEquals(result, lingers);
      assertEquals(calls.map(({ command, args }) => [command, ...args]), [
        ["loginctl", "show-user", String(Deno.uid()), "--property=Linger"],
      ]);
    }
  },
});

Deno.test({
  name: "readUserLingering: no clear answer is null, and never an error",
  ignore,
  fn: async () => {
    const replies: Reply[] = [
      () => ({ stdout: "Linger=no\n", code: 1 }),
      () => ({ stdout: "something else\n", code: 0 }),
      () => {
        throw new Deno.errors.NotFound("loginctl");
      },
      () => {
        throw new DOMException("timed out", "TimeoutError");
      },
    ];
    for (const reply of replies) assertEquals((await ask(reply)).result, null);
  },
});

Deno.test("readUserLingering: asks nothing off Linux", async () => {
  const { result, calls } = await withMockedCommand(
    () => ({ stdout: "Linger=yes\n", code: 0 }),
    () => readUserLingering({ os: "darwin" }),
  );
  assertEquals(result, null);
  assertEquals(calls, []);
});
