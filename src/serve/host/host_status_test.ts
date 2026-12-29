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
import {
  type HostProcessProbe,
  HostRecord,
} from "../../domain/serve/host_record.ts";
import {
  hostRecordPath,
  writeHostRecord,
} from "../../infrastructure/persistence/host_record_file.ts";
import {
  statusFileName,
  wantedFileName,
} from "../../infrastructure/persistence/hosted_workspace_file_repository.ts";
import { writeHostedWorkspaceStatus } from "../../infrastructure/persistence/hosted_workspace_status_file.ts";
import { readHostStatus } from "./host_status.ts";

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

const RECORD = HostRecord.starting({
  pid: 4242,
  processStart: "100",
  version: "20261211.0.0",
  capabilities: [],
  address: "http://127.0.0.1:8080",
  startedBy: "foreground",
}).listening();

const present = (): HostProcessProbe => ({ present: true, startTime: "100" });
const gone = (): HostProcessProbe => ({ present: false });

Deno.test("readHostStatus: a missing state folder is no record and no workspaces, and is not created", async () => {
  await withTempDir(async (dir) => {
    const stateDir = join(dir, "serve-host");
    const status = await readHostStatus(stateDir, present);
    assertEquals(status.record, { kind: "absent" });
    assertEquals(status.workspaces, []);
    let created = true;
    try {
      await Deno.lstat(stateDir);
    } catch {
      created = false;
    }
    assertEquals(created, false);
  });
});

Deno.test("readHostStatus: a record is judged live while its process runs, stale once gone", async () => {
  await withTempDir(async (dir) => {
    await writeHostRecord(dir, RECORD);
    const live = await readHostStatus(dir, present);
    assert(live.record.kind === "found");
    assertEquals(live.record.liveness, "live");
    assertEquals(live.record.record.address, "http://127.0.0.1:8080");
    const stale = await readHostStatus(dir, gone);
    assert(stale.record.kind === "found");
    assertEquals(stale.record.liveness, "stale");
  });
});

Deno.test("readHostStatus: a stopped record is stopped with its reason, whatever the process", async () => {
  await withTempDir(async (dir) => {
    await writeHostRecord(dir, RECORD.stopped("restart"));
    const status = await readHostStatus(dir, present);
    assert(status.record.kind === "found");
    assertEquals(status.record.liveness, "stopped");
    assertEquals(status.record.record.stopReason, "restart");
  });
});

Deno.test("readHostStatus: an unreadable record says why", async () => {
  await withTempDir(async (dir) => {
    await Deno.writeTextFile(hostRecordPath(dir), "{");
    const status = await readHostStatus(dir, present);
    assert(status.record.kind === "unreadable");
    assert(status.record.reason.length > 0);
  });
});

Deno.test("readHostStatus: each wanted workspace has a row, found, not reported yet, or unreadable", async () => {
  await withTempDir(async (dir) => {
    for (const name of ["gamma", "alpha", "beta"]) {
      await Deno.writeTextFile(
        join(dir, wantedFileName(name)),
        "wanted: active\n",
      );
    }
    await writeHostedWorkspaceStatus(dir, "alpha", {
      state: "ready",
      wanted: "active",
      restarts: 2,
      reason: null,
      updatedAt: "2026-12-11T00:00:00.000Z",
    });
    await Deno.writeTextFile(join(dir, statusFileName("gamma")), "state: [");
    const status = await readHostStatus(dir, present);
    assertEquals(status.workspaces.map((w) => [w.name, w.kind]), [
      ["alpha", "found"],
      ["beta", "absent"],
      ["gamma", "unreadable"],
    ]);
    const alpha = status.workspaces[0];
    assert(alpha.kind === "found");
    assertEquals(alpha.state, "ready");
    assertEquals(alpha.restarts, 2);
  });
});

Deno.test("readHostStatus: a state folder that cannot be listed is reported, not thrown", async () => {
  await withTempDir(async (dir) => {
    const stateDir = join(dir, "serve-host");
    await Deno.writeTextFile(stateDir, "a file where the folder should be");
    const status = await readHostStatus(stateDir, present);
    assertEquals(status.workspaces, []);
    assert(status.workspacesProblem !== null);
  });
});
