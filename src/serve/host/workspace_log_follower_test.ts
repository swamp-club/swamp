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
import { followWorkspaceLog } from "./workspace_log_follower.ts";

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

const messages = (
  entries: Awaited<
    ReturnType<
      Awaited<ReturnType<typeof followWorkspaceLog>>["poll"]
    >
  >,
) => entries.map((e) => e.kind === "line" ? e.line.message : e.count);

Deno.test("followWorkspaceLog: from the end, only lines written after it started are read, each once and only when complete", async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, "edge-dns.log");
    await Deno.writeTextFile(path, line("old"));
    const follower = await followWorkspaceLog(path, { fromEnd: true });
    assertEquals(await follower.poll(), []);
    const next = line("new");
    await Deno.writeTextFile(path, next.slice(0, 20), { append: true });
    assertEquals(await follower.poll(), []);
    await Deno.writeTextFile(path, next.slice(20), { append: true });
    assertEquals(messages(await follower.poll()), ["new"]);
    assertEquals(await follower.poll(), []);
  });
});

Deno.test("followWorkspaceLog: a missing file reads nothing until it appears, and from the start reads what is there", async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, "edge-dns.log");
    const follower = await followWorkspaceLog(path, { fromEnd: true });
    assertEquals(await follower.poll(), []);
    await Deno.writeTextFile(path, line("a") + line("b"));
    assertEquals(messages(await follower.poll()), ["a", "b"]);
  });
});

Deno.test("followWorkspaceLog: a rolled log, renamed away and started afresh, is read from its start", async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, "edge-dns.log");
    await Deno.writeTextFile(path, line("one") + line("two"));
    const follower = await followWorkspaceLog(path, { fromEnd: false });
    assertEquals(messages(await follower.poll()), ["one", "two"]);
    await Deno.rename(path, `${path}.1`);
    await Deno.writeTextFile(path, line("three-is-longer-than-before"));
    assertEquals(messages(await follower.poll()), [
      "three-is-longer-than-before",
    ]);
    await Deno.writeTextFile(path, line("x"));
    assertEquals(messages(await follower.poll()), ["x"]);
  });
});

Deno.test("followWorkspaceLog: a line that is not the host's JSON is counted, never shown", async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, "edge-dns.log");
    await Deno.writeTextFile(
      path,
      'not json\n{"time":1}\n' + line("ok"),
    );
    const follower = await followWorkspaceLog(path, { fromEnd: false });
    assertEquals(messages(await follower.poll()), ["ok", 2]);
  });
});

Deno.test("followWorkspaceLog: from a position, reads on from there, and from the start once the file is replaced", async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, "edge-dns.log");
    await Deno.writeTextFile(path, line("one") + line("two"));
    const { ino } = await Deno.stat(path);
    const follower = await followWorkspaceLog(path, {
      from: { identity: ino, offset: line("one").length },
    });
    assertEquals(messages(await follower.poll()), ["two"]);
    await Deno.remove(path);
    await Deno.writeTextFile(path, line("fresh"));
    assertEquals(messages(await follower.poll()), ["fresh"]);
  });
});
