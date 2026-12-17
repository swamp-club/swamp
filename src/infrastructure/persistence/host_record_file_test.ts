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

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { HostRecord } from "../../domain/serve/host_record.ts";
import {
  currentProcessStart,
  HOST_RECORD_FILE,
  hostRecordPath,
  probeHostProcess,
  processStartedAt,
  readHostRecord,
  writeHostRecord,
} from "./host_record_file.ts";
import { scanWorkspaces } from "./hosted_workspace_folder_scan.ts";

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
  version: "20261211.0.0",
  capabilities: [],
  address: "http://127.0.0.1:8080",
  startedBy: "daemon",
});

Deno.test("writeHostRecord: readHostRecord reads back the record, and rewrites replace it", async () => {
  await withTempDir(async (dir) => {
    await writeHostRecord(dir, RECORD);
    const first = await readHostRecord(dir);
    assert(first.kind === "found");
    assertEquals(first.record.fields, RECORD.fields);

    await writeHostRecord(dir, RECORD.listening());
    const second = await readHostRecord(dir);
    assert(second.kind === "found");
    assertEquals(second.record.state, "listening");
    // the temp file of the atomic write is gone
    const names = (await Array.fromAsync(Deno.readDir(dir))).map((e) => e.name);
    assertEquals(names, [HOST_RECORD_FILE]);
  });
});

Deno.test("readHostRecord: a missing file is absent, a malformed one unreadable with its reason", async () => {
  await withTempDir(async (dir) => {
    assertEquals(await readHostRecord(dir), { kind: "absent" });
    await Deno.writeTextFile(hostRecordPath(dir), '{"pid": "x"}');
    const read = await readHostRecord(dir);
    assert(read.kind === "unreadable");
    assertStringIncludes(read.reason, "pid");
  });
});

Deno.test("scanWorkspaces: the host record is never taken for a workspace", async () => {
  await withTempDir(async (dir) => {
    await writeHostRecord(dir, RECORD);
    assertEquals((await scanWorkspaces(dir)).wantedFiles, []);
  });
});

Deno.test("probeHostProcess: this process is present, with the start time currentProcessStart gives", () => {
  const probe = probeHostProcess(Deno.pid);
  assertEquals(probe.present, true);
  assertEquals(probe.startTime, currentProcessStart());
  const record = HostRecord.starting({
    pid: Deno.pid,
    ...(probe.startTime !== undefined ? { processStart: probe.startTime } : {}),
    version: "v",
    capabilities: [],
    address: "http://127.0.0.1:8080",
    startedBy: "foreground",
  });
  assertEquals(record.judge(probeHostProcess), "live");
});

Deno.test("processStartedAt: this process's start token is a time no later than this module loaded", () => {
  const token = currentProcessStart();
  // a platform or sandbox that cannot read the start writes no token
  if (token === undefined) return;
  const startedAt = processStartedAt(token);
  assert(startedAt !== undefined, token);
  // btime follows the wall clock, which NTP may step while the test runs
  assert(startedAt <= performance.timeOrigin + 2000, `${startedAt}`);
  assert(startedAt > performance.timeOrigin - 24 * 60 * 60 * 1000);
});
