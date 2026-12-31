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
import {
  LocalServeMarkFileRepository,
  localServeMarkPath,
} from "./local_serve_mark_file.ts";
import { scanWorkspaces } from "./hosted_workspace_folder_scan.ts";

Deno.test("LocalServeMarkFileRepository: round-trips, stays private, and is no workspace to the host's scan", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const marks = new LocalServeMarkFileRepository(dir);
    assertEquals(await marks.find("shop"), { kind: "absent" });
    const mark = {
      name: "shop",
      folder: "/repos/shop",
      installedService: true,
    };
    await marks.save(mark);
    assertEquals(await marks.find("shop"), { kind: "found", mark });
    if (Deno.build.os !== "windows") {
      const { mode } = await Deno.stat(localServeMarkPath(dir, "shop"));
      assertEquals(mode! & 0o777, 0o600);
    }
    assertEquals((await scanWorkspaces(dir)).wantedFiles, []);
    await marks.remove("shop");
    await marks.remove("shop");
    assertEquals(await marks.find("shop"), { kind: "absent" });
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("LocalServeMarkFileRepository: a damaged mark is unreadable, never a match", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const marks = new LocalServeMarkFileRepository(dir);
    for (const text of ["", "folder: [", "folder: /x\n", "x".repeat(9000)]) {
      await Deno.writeTextFile(localServeMarkPath(dir, "shop"), text);
      assertEquals((await marks.find("shop")).kind, "unreadable");
    }
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
