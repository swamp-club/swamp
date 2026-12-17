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

import { assert, assertEquals } from "@std/assert";
import { join } from "@std/path";
import { followWorkspaceLog } from "./workspace_log_follower.ts";
import {
  readWorkspaceLogTail,
  type WorkspaceLogTailLimits,
} from "./workspace_log_tail.ts";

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

const LIMITS: WorkspaceLogTailLimits = {
  lines: 200,
  scanBytes: 1024 * 1024,
  replyChars: 1024 * 1024,
  messageChars: 1024,
};

const lines = (count: number, prefix = "m") =>
  Array.from({ length: count }, (_, i) => line(`${prefix}${i}`)).join("");

Deno.test("readWorkspaceLogTail: the last lines, oldest first, and none for a missing log", async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, "edge-dns.log");
    assertEquals(await readWorkspaceLogTail(path, LIMITS), {
      lines: [],
      skipped: 0,
      truncated: false,
      end: { identity: null, offset: 0 },
    });
    await Deno.writeTextFile(path, lines(250));
    const tail = await readWorkspaceLogTail(path, LIMITS);
    assert(tail !== null);
    assertEquals(tail.lines.length, 200);
    assertEquals(tail.lines[0].message, "m50");
    assertEquals(tail.lines[199].message, "m249");
    assertEquals(tail.truncated, false);
    const three = await readWorkspaceLogTail(path, { ...LIMITS, lines: 3 });
    assertEquals(three?.lines.map((l) => l.message), ["m247", "m248", "m249"]);
  });
});

Deno.test("readWorkspaceLogTail: the previous file fills in when the current one holds fewer lines", async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, "edge-dns.log");
    await Deno.writeTextFile(`${path}.1`, lines(5, "old"));
    await Deno.writeTextFile(path, lines(2, "new"));
    const tail = await readWorkspaceLogTail(path, { ...LIMITS, lines: 4 });
    assertEquals(tail?.lines.map((l) => l.message), [
      "old3",
      "old4",
      "new0",
      "new1",
    ]);
  });
});

Deno.test("readWorkspaceLogTail: a line that is not the host's JSON is counted, and a line still being written is left for the follow", async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, "edge-dns.log");
    const partial = line("later");
    await Deno.writeTextFile(
      path,
      line("a") + "not json\n" + line("b") + partial.slice(0, 10),
    );
    const tail = await readWorkspaceLogTail(path, LIMITS);
    assert(tail !== null);
    assertEquals(tail.lines.map((l) => l.message), ["a", "b"]);
    assertEquals(tail.skipped, 1);
    const size = (await Deno.stat(path)).size;
    assertEquals(tail.end.offset, size - 10);
    const follower = await followWorkspaceLog(path, { from: tail.end });
    await Deno.writeTextFile(path, partial.slice(10) + line("next"), {
      append: true,
    });
    const next = await follower.poll();
    assertEquals(
      next.map((e) => e.kind === "line" ? e.line.message : e.count),
      ["later", "next"],
    );
  });
});

Deno.test("readWorkspaceLogTail: a long message is cut, and older lines past the reply's budget are left out, both marked truncated", async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, "edge-dns.log");
    await Deno.writeTextFile(path, line("x".repeat(5000)));
    const cut = await readWorkspaceLogTail(path, LIMITS);
    assertEquals(cut?.lines[0].message.length, 1024);
    assertEquals(cut?.truncated, true);
    await Deno.writeTextFile(path, lines(50));
    const budget = await readWorkspaceLogTail(path, {
      ...LIMITS,
      replyChars: 10,
    });
    // three 3-character messages fit a 10-character budget
    assertEquals(budget?.lines.map((l) => l.message), ["m47", "m48", "m49"]);
    assertEquals(budget?.truncated, true);
  });
});

Deno.test("readWorkspaceLogTail: past the scan budget, fewer lines than asked are read and marked truncated", async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, "edge-dns.log");
    await Deno.writeTextFile(path, lines(100));
    const one = line("m99").length;
    const tail = await readWorkspaceLogTail(path, {
      ...LIMITS,
      scanBytes: one * 3 + 5,
    });
    assertEquals(tail?.lines.map((l) => l.message), ["m97", "m98", "m99"]);
    assertEquals(tail?.truncated, true);
  });
});

Deno.test("readWorkspaceLogTail: a log that is not a regular file is refused", async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, "edge-dns.log");
    await Deno.mkdir(path);
    assertEquals(await readWorkspaceLogTail(path, LIMITS), null);
  });
});

Deno.test("readWorkspaceLogTail: a scan window that starts on a line's first byte keeps that line", async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, "edge-dns.log");
    await Deno.writeTextFile(path, lines(10));
    const one = line("m9").length;
    const tail = await readWorkspaceLogTail(path, {
      ...LIMITS,
      scanBytes: one * 2,
    });
    assertEquals(tail?.lines.map((l) => l.message), ["m8", "m9"]);
  });
});

Deno.test("readWorkspaceLogTail: a current file that uses the whole scan budget leaves the previous one unread and says so", async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, "edge-dns.log");
    await Deno.writeTextFile(`${path}.1`, lines(5, "old"));
    await Deno.writeTextFile(path, lines(2, "new"));
    const size = (await Deno.stat(path)).size;
    const tail = await readWorkspaceLogTail(path, {
      ...LIMITS,
      scanBytes: size,
    });
    assertEquals(tail?.lines.map((l) => l.message), ["new0", "new1"]);
    assertEquals(tail?.truncated, true);
  });
});
