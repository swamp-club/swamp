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

import { assertEquals, assertRejects } from "@std/assert";
import {
  FreezeRefusedError,
  otherSwampProcesses,
  parseProcessTable,
  scanForOtherSwampProcesses,
} from "./v2_freeze.ts";

const TABLE = `
    1     0     0 /sbin/init
  100     1  1000 -zsh
  200   100  1000 swamp datastore migrate-v3 cutover
  201   200  1000 /usr/bin/git status
  202   200  1000 /home/u/.swamp/bin/swamp telemetry_sender --flush
  300   100  1000 swamp serve --port 9090
  400     1   999 /usr/local/bin/swamp workflow run nightly
  500     1  1000 deno run -A main.ts behavior run x
  600     1  1000 /usr/bin/vim notes-about-swampy-things.md
  700     1  1000 /bin/zsh -c cd ~/q && swamp data list ops --json
  701   700  1000 swamp data list ops --json
  800     1  1000 /usr/bin/ssh -T host -- swamp data list x
  900     1 -1181384723 /usr/local/bin/swamp serve
`;

Deno.test("otherSwampProcesses: finds swamp processes of every user and dev builds, never this one, its ancestors, its children or a sibling's non-swamp process", () => {
  const found = otherSwampProcesses(parseProcessTable(TABLE), 200)
    .map((row) => row.pid);
  assertEquals(found, [300, 400, 500, 701, 900]);
});

Deno.test("scanForOtherSwampProcesses: refuses when ps fails, gives no table, or the table lacks this process", async () => {
  await assertRejects(
    () => scanForOtherSwampProcesses(() => Promise.reject(new Error("no ps"))),
    FreezeRefusedError,
  );
  await assertRejects(
    () =>
      scanForOtherSwampProcesses(() =>
        Promise.resolve({ code: 0, stdout: "" })
      ),
    FreezeRefusedError,
  );
  await assertRejects(
    () =>
      scanForOtherSwampProcesses(() =>
        Promise.resolve({ code: 0, stdout: "  1 0 0 /sbin/init\n" })
      ),
    FreezeRefusedError,
  );
});

Deno.test("scanForOtherSwampProcesses: the real ps lists this process", async () => {
  if (Deno.build.os === "windows") return;
  const others = await scanForOtherSwampProcesses();
  assertEquals(others.some((row) => row.pid === Deno.pid), false);
});
