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
import { join } from "@std/path";
import { freeBytesAt } from "./disk_space.ts";

const df = (stdout: string, code = 0) => (_cmd: string, args: string[]) => {
  seen.push(args[1]);
  return Promise.resolve({ code, stdout });
};
const seen: string[] = [];
const HEADER = "Filesystem 1024-blocks Used Available Capacity Mounted on\n";

Deno.test("freeBytesAt: reads the available column of df -P", async () => {
  assertEquals(
    await freeBytesAt(
      "/",
      df(HEADER + "/dev/disk3s1 976490576 512000 400000 2% /\n"),
    ),
    400000 * 1024,
  );
});

Deno.test("freeBytesAt: a filesystem name or mount point with spaces does not shift the column", async () => {
  assertEquals(
    await freeBytesAt(
      "/",
      df(HEADER + "map auto_home 0 0 0 100% /System/Volumes/Data/home\n"),
    ),
    0,
  );
  assertEquals(
    await freeBytesAt(
      "/",
      df(HEADER + "//user@nas/My Share 1000 100 900 10% /Volumes/My Share\n"),
    ),
    900 * 1024,
  );
});

Deno.test("freeBytesAt: a failed df, a throwing run or an unreadable line says nothing", async () => {
  assertEquals(await freeBytesAt("/", df("", 1)), undefined);
  assertEquals(
    await freeBytesAt("/", () => Promise.reject(new Error("no df"))),
    undefined,
  );
  assertEquals(await freeBytesAt("/", df(HEADER + "garbage\n")), undefined);
});

Deno.test("freeBytesAt: a path not made yet asks about its nearest existing parent", async () => {
  const dir = await Deno.makeTempDir();
  try {
    seen.length = 0;
    await freeBytesAt(
      join(dir, "not", "yet"),
      df(HEADER + "/dev/x 10 1 9 10% /\n"),
    );
    assertEquals(seen, [dir]);
  } finally {
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
});
