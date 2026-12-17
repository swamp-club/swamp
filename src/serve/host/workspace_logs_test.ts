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
import {
  workspaceLogFile,
  workspaceLogOwnerFile,
  workspaceLogsDir,
} from "./host_layout.ts";
import {
  createWorkspaceLogs,
  readWorkspaceLogOwner,
} from "./workspace_logs.ts";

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
const FOLDER = join("projects", "edge");
const OTHER_FOLDER = join("projects", "someone-else");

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
    const output = logs.openOutput("edge", FOLDER);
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
    logs.openOutput("quiet", FOLDER);
    await logs.closeAll();
    assertEquals(await exists(workspaceLogFile(dir, "quiet")), false);
  });
});

Deno.test("WorkspaceLogs: every child of a workspace writes the one file, across restarts", async () => {
  await withTempDir(async (dir) => {
    const logs = createWorkspaceLogs({ stateDir: dir, now: () => NOW });
    logs.openOutput("edge", FOLDER)({
      source: "stderr",
      level: "info",
      message: "1",
    });
    logs.openOutput("edge", FOLDER)({
      source: "stderr",
      level: "info",
      message: "2",
    });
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
    logs.openOutput("edge", FOLDER)({
      source: "stderr",
      level: "info",
      message: "x",
    });
    await logs.closeAll();
    const path = workspaceLogFile(dir, "edge");
    assertEquals((await Deno.stat(path)).mode! & 0o777, 0o600);
  });
});

Deno.test("WorkspaceLogs: remove deletes the log and its previous file, and a late line from an earlier child does not bring it back", async () => {
  await withTempDir(async (dir) => {
    const logs = createWorkspaceLogs({ stateDir: dir, capBytes: 10 });
    const early = logs.openOutput("edge", FOLDER);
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
    logs.openOutput("edge", FOLDER)({
      source: "stderr",
      level: "info",
      message: "old",
    });
    await logs.remove("edge");
    logs.openOutput("edge", FOLDER)({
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
    const output = logs.openOutput("edge", FOLDER);
    await logs.closeAll();
    output({ source: "stderr", level: "info", message: "after" });
    assertEquals(await exists(workspaceLogFile(dir, "edge")), false);
  });
});

Deno.test("WorkspaceLogs: a child spawned while its log is being removed writes a new file the removal does not delete", async () => {
  await withTempDir(async (dir) => {
    const logs = createWorkspaceLogs({ stateDir: dir, now: () => NOW });
    logs.openOutput("edge", FOLDER)({
      source: "stderr",
      level: "info",
      message: "old",
    });
    const removing = logs.remove("edge");
    logs.openOutput("edge", FOLDER)({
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

const line = (message: string) => ({
  source: "stderr" as const,
  level: "info" as const,
  message,
});

async function messagesOf(path: string): Promise<string[]> {
  return (await recordsOf(path)).map((r) => (r as { message: string }).message);
}

Deno.test("WorkspaceLogs: a workspace of a reused name never sees the log another folder's workspace wrote", async () => {
  await withTempDir(async (dir) => {
    const first = createWorkspaceLogs({ stateDir: dir });
    first.openOutput("team", OTHER_FOLDER)(line("the first team's secret"));
    await first.closeAll();

    const second = createWorkspaceLogs({ stateDir: dir });
    second.openOutput("team", FOLDER)(line("the second team's line"));
    await second.closeAll();
    const path = workspaceLogFile(dir, "team");
    assertEquals(await messagesOf(path), ["the second team's line"]);
    assertEquals(
      await Deno.readTextFile(workspaceLogOwnerFile(dir, "team")),
      FOLDER,
    );
  });
});

Deno.test("WorkspaceLogs: a log with no owner is not appended to", async () => {
  await withTempDir(async (dir) => {
    const path = workspaceLogFile(dir, "team");
    await Deno.mkdir(workspaceLogsDir(dir), { recursive: true });
    await Deno.writeTextFile(path, "left by someone\n");
    await Deno.writeTextFile(`${path}.1`, "older\n");
    const logs = createWorkspaceLogs({ stateDir: dir });
    logs.openOutput("team", FOLDER)(line("mine"));
    await logs.closeAll();
    assertEquals(await messagesOf(path), ["mine"]);
    assertEquals(await exists(`${path}.1`), false);
  });
});

Deno.test("WorkspaceLogs: the same folder's workspace keeps its log across host restarts", async () => {
  await withTempDir(async (dir) => {
    for (const message of ["before the restart", "after it"]) {
      const logs = createWorkspaceLogs({ stateDir: dir });
      logs.openOutput("edge", FOLDER)(line(message));
      await logs.closeAll();
    }
    assertEquals(await messagesOf(workspaceLogFile(dir, "edge")), [
      "before the restart",
      "after it",
    ]);
  });
});

Deno.test("WorkspaceLogs: a workspace served from another folder mid-session starts a fresh log, and the old child's late lines are dropped", async () => {
  await withTempDir(async (dir) => {
    const logs = createWorkspaceLogs({ stateDir: dir });
    const old = logs.openOutput("edge", OTHER_FOLDER);
    old(line("from the old folder"));
    const fresh = logs.openOutput("edge", FOLDER);
    old(line("late, from the old folder"));
    fresh(line("from the new folder"));
    await logs.closeAll();
    assertEquals(await messagesOf(workspaceLogFile(dir, "edge")), [
      "from the new folder",
    ]);
  });
});

Deno.test("WorkspaceLogs: sweep removes every file of a name not kept, and leaves kept names and other files", async () => {
  await withTempDir(async (dir) => {
    const logs = createWorkspaceLogs({ stateDir: dir });
    logs.openOutput("kept", FOLDER)(line("kept"));
    logs.openOutput("gone", OTHER_FOLDER)(line("gone"));
    await logs.closeAll();
    const gone = workspaceLogFile(dir, "gone");
    await Deno.writeTextFile(`${gone}.1`, "older\n");
    await Deno.writeTextFile(join(workspaceLogsDir(dir), "README"), "x");

    await createWorkspaceLogs({ stateDir: dir }).sweep(["kept"]);
    const names = (await Array.fromAsync(Deno.readDir(workspaceLogsDir(dir))))
      .map((e) => e.name).sort();
    assertEquals(names, ["README", "kept.log", "kept.owner"]);
  });
});

Deno.test("WorkspaceLogs: sweep with no logs folder does nothing", async () => {
  await withTempDir(async (dir) => {
    await createWorkspaceLogs({ stateDir: dir }).sweep([]);
    assertEquals(await exists(workspaceLogsDir(dir)), false);
  });
});

Deno.test("WorkspaceLogs: remove deletes the owner file too", async () => {
  await withTempDir(async (dir) => {
    const logs = createWorkspaceLogs({ stateDir: dir });
    logs.openOutput("edge", FOLDER)(line("x"));
    await logs.remove("edge");
    await logs.closeAll();
    assertEquals(await exists(workspaceLogOwnerFile(dir, "edge")), false);
  });
});

Deno.test("WorkspaceLogs: a folder change before the old child wrote anything still drops that child's late lines", async () => {
  await withTempDir(async (dir) => {
    const logs = createWorkspaceLogs({ stateDir: dir });
    const old = logs.openOutput("edge", OTHER_FOLDER);
    const fresh = logs.openOutput("edge", FOLDER);
    old(line("late, from the old folder"));
    fresh(line("from the new folder"));
    await logs.closeAll();
    assertEquals(await messagesOf(workspaceLogFile(dir, "edge")), [
      "from the new folder",
    ]);
    assertEquals(
      await Deno.readTextFile(workspaceLogOwnerFile(dir, "edge")),
      FOLDER,
    );
  });
});

Deno.test("readWorkspaceLogOwner: the folder its workspace wrote; absent with no file or an empty one, and not_a_file for anything but a regular file", async () => {
  await withTempDir(async (dir) => {
    assertEquals(await readWorkspaceLogOwner(dir, "edge-dns"), {
      kind: "absent",
    });
    const owner = workspaceLogOwnerFile(dir, "edge-dns");
    await Deno.mkdir(join(dir, "logs", "workspaces"), { recursive: true });
    await Deno.writeTextFile(owner, "");
    assertEquals(await readWorkspaceLogOwner(dir, "edge-dns"), {
      kind: "absent",
    });
    await Deno.writeTextFile(owner, "/srv/edge-dns");
    assertEquals(await readWorkspaceLogOwner(dir, "edge-dns"), {
      kind: "found",
      folder: "/srv/edge-dns",
    });
    await Deno.remove(owner);
    await Deno.mkdir(owner);
    assertEquals(await readWorkspaceLogOwner(dir, "edge-dns"), {
      kind: "not_a_file",
    });
  });
});
