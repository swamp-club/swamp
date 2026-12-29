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
import { workspaceLogFile } from "./host_layout.ts";
import {
  createWorkspaceLogReader,
  WORKSPACE_LOG_LIMITS,
} from "./workspace_log_reader.ts";

async function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const tempDir = await Deno.makeTempDir();
  try {
    await fn(tempDir);
  } finally {
    if (Deno.build.os === "windows") {
      await Deno.remove(tempDir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(tempDir, { recursive: true });
    }
  }
}

const line = (message: string) =>
  `${
    JSON.stringify({
      time: "2026-12-01T10:00:00.000Z",
      source: "record",
      level: "info",
      message,
    })
  }\n`;

Deno.test("createWorkspaceLogReader: a follow from the tail's end cuts a long message, counts a line that is not the host's JSON, and says it cut", async () => {
  await withTempDir(async (dir) => {
    await Deno.mkdir(join(dir, "logs", "workspaces"), { recursive: true });
    const path = workspaceLogFile(dir, "edge-dns");
    await Deno.writeTextFile(path, line("old"));
    const reader = createWorkspaceLogReader(dir);
    const tail = await reader.tail("edge-dns", 200);
    assertEquals(tail?.lines.map((l) => l.message), ["old"]);
    const follow = await reader.follow("edge-dns", tail!.end);
    const long = "x".repeat(WORKSPACE_LOG_LIMITS.messageChars + 10);
    await Deno.writeTextFile(path, line(long) + "not json\n" + line("short"), {
      append: true,
    });
    const batch = await follow.poll();
    assertEquals(
      batch.lines.map((l) => l.message.length),
      [WORKSPACE_LOG_LIMITS.messageChars, 5],
    );
    assertEquals(batch.skipped, 1);
    assertEquals(batch.truncated, true);
    assertEquals(await follow.poll(), {
      lines: [],
      skipped: 0,
      truncated: false,
    });
  });
});
