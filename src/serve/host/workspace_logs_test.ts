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
import { createWorkspaceLogs } from "./workspace_logs.ts";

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

const NOW = new Date("2026-12-11T12:00:00.000Z");

async function recordsOf(path: string): Promise<unknown[]> {
  return (await Deno.readTextFile(path)).split("\n").filter((l) => l !== "")
    .map((line) => JSON.parse(line));
}

async function exists(path: string): Promise<boolean> {
  return await Deno.lstat(path).then(() => true, () => false);
}

Deno.test("WorkspaceLogs: each line is one JSON object with its time, source, level and message", async () => {
  await withTempDir(async (dir) => {
    const logs = createWorkspaceLogs({ stateDir: dir, now: () => NOW });
    const output = logs.openOutput("edge");
    output({ source: "record", level: "warning", message: "slow" });
    output({ source: "stderr", level: "info", message: "boom" });
    await logs.closeAll();
    assertEquals(await recordsOf(workspaceLogFile(dir, "edge")), [
      {
        time: NOW.toISOString(),
        source: "record",
        level: "warning",
        message: "slow",
      },
      {
        time: NOW.toISOString(),
        source: "stderr",
        level: "info",
        message: "boom",
      },
    ]);
  });
});

Deno.test("WorkspaceLogs: a workspace with no output has no file", async () => {
  await withTempDir(async (dir) => {
    const logs = createWorkspaceLogs({ stateDir: dir });
    logs.openOutput("quiet");
    await logs.closeAll();
    assertEquals(await exists(workspaceLogFile(dir, "quiet")), false);
  });
});

Deno.test("WorkspaceLogs: every child of a workspace writes the one file, across restarts", async () => {
  await withTempDir(async (dir) => {
    const logs = createWorkspaceLogs({ stateDir: dir, now: () => NOW });
    logs.openOutput("edge")({ source: "stderr", level: "info", message: "1" });
    logs.openOutput("edge")({ source: "stderr", level: "info", message: "2" });
    await logs.closeAll();
    const messages = (await recordsOf(workspaceLogFile(dir, "edge"))).map((
      r,
    ) => (r as { message: string }).message);
    assertEquals(messages, ["1", "2"]);
  });
});

Deno.test("WorkspaceLogs: the file is private to the host's user", {
  ignore: Deno.build.os === "windows",
}, async () => {
  await withTempDir(async (dir) => {
    const logs = createWorkspaceLogs({ stateDir: dir });
    logs.openOutput("edge")({ source: "stderr", level: "info", message: "x" });
    await logs.closeAll();
    const path = workspaceLogFile(dir, "edge");
    assertEquals((await Deno.stat(path)).mode! & 0o777, 0o600);
  });
});

Deno.test("WorkspaceLogs: remove deletes the log and its previous file, and a late line from an earlier child does not bring it back", async () => {
  await withTempDir(async (dir) => {
    const logs = createWorkspaceLogs({ stateDir: dir, capBytes: 10 });
    const early = logs.openOutput("edge");
    early({ source: "stderr", level: "info", message: "first long line" });
    early({ source: "stderr", level: "info", message: "second long line" });
    const path = workspaceLogFile(dir, "edge");
    await logs.remove("edge");
    assertEquals(await exists(path), false);
    assertEquals(await exists(`${path}.1`), false);

    early({ source: "stderr", level: "info", message: "late" });
    await logs.closeAll();
    assertEquals(await exists(path), false);
  });
});

Deno.test("WorkspaceLogs: a child spawned after a removal writes a fresh log", async () => {
  await withTempDir(async (dir) => {
    const logs = createWorkspaceLogs({ stateDir: dir, now: () => NOW });
    logs.openOutput("edge")({
      source: "stderr",
      level: "info",
      message: "old",
    });
    await logs.remove("edge");
    logs.openOutput("edge")({
      source: "stderr",
      level: "info",
      message: "new",
    });
    await logs.closeAll();
    const messages = (await recordsOf(workspaceLogFile(dir, "edge"))).map((
      r,
    ) => (r as { message: string }).message);
    assertEquals(messages, ["new"]);
  });
});

Deno.test("WorkspaceLogs: removing a workspace that never wrote is a no-op", async () => {
  await withTempDir(async (dir) => {
    const logs = createWorkspaceLogs({ stateDir: dir });
    await logs.remove("edge");
    await logs.closeAll();
  });
});

Deno.test("WorkspaceLogs: nothing is written after closeAll", async () => {
  await withTempDir(async (dir) => {
    const logs = createWorkspaceLogs({ stateDir: dir });
    const output = logs.openOutput("edge");
    await logs.closeAll();
    output({ source: "stderr", level: "info", message: "after" });
    assertEquals(await exists(workspaceLogFile(dir, "edge")), false);
  });
});

Deno.test("WorkspaceLogs: a child spawned while its log is being removed writes a new file the removal does not delete", async () => {
  await withTempDir(async (dir) => {
    const logs = createWorkspaceLogs({ stateDir: dir, now: () => NOW });
    logs.openOutput("edge")({
      source: "stderr",
      level: "info",
      message: "old",
    });
    const removing = logs.remove("edge");
    logs.openOutput("edge")({
      source: "stderr",
      level: "info",
      message: "new",
    });
    await removing;
    await logs.closeAll();
    const messages = (await recordsOf(workspaceLogFile(dir, "edge"))).map((
      r,
    ) => (r as { message: string }).message);
    assertEquals(messages, ["new"]);
  });
});

Deno.test("WorkspaceLogs: a log that cannot be deleted is left, and its removal still resolves", async () => {
  await withTempDir(async (dir) => {
    const logs = createWorkspaceLogs({ stateDir: dir });
    const path = workspaceLogFile(dir, "edge");
    // a non-empty folder where the previous file would be cannot be removed as a file
    await Deno.mkdir(join(`${path}.1`, "held"), { recursive: true });
    await logs.remove("edge");
    assertEquals(await exists(`${path}.1`), true);
    await logs.closeAll();
  });
});
