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

import { assertEquals, assertStringIncludes } from "@std/assert";
import { join } from "@std/path";
import { waitFor } from "@swamp-club/swamp-testing";
import {
  fileSupervisorDeps,
  type FileSupervisorPrimitives,
  type SupervisorRequests,
} from "./windows_daemon_supervisor.ts";
import { LOG_ROLL_BYTES, rollLog } from "../logging/rolling_log_file.ts";
import { makeTempDaemonDir } from "./windows_task_daemon_test_helpers.ts";

async function exists(path: string): Promise<boolean> {
  try {
    await Deno.stat(path);
    return true;
  } catch {
    return false;
  }
}

function primitives(
  overrides: Partial<FileSupervisorPrimitives> = {},
): FileSupervisorPrimitives {
  return {
    attachJob: () => undefined,
    processStart: (pid) => `start-${pid}`,
    listenForStop: () => undefined,
    requestStop: () => true,
    kill: () => {},
    parentPid: 3,
    ...overrides,
  };
}

async function setUp(
  dir: string,
  overrides?: Partial<FileSupervisorPrimitives>,
) {
  const paths = {
    specPath: join(dir, "spec.json"),
    pidRecordPath: join(dir, "pid.json"),
    stopRequestPath: join(dir, "stop-requested"),
    restartRequestPath: join(dir, "restart-requested"),
  };
  const logPath = join(dir, "serve.log");
  if (!(await exists(paths.specPath))) {
    await Deno.writeTextFile(paths.specPath, "{}");
  }
  const deps = await fileSupervisorDeps(
    { ...paths, logPath },
    primitives(overrides),
  );
  const log = { [Symbol.asyncDispose]: () => deps.close() };
  return { paths, logPath, log, deps };
}

function recorder() {
  const seen: string[] = [];
  const requests: SupervisorRequests = {
    stop: (reason) => seen.push(`stop: ${reason}`),
    restart: () => seen.push("restart"),
  };
  return { seen, requests };
}

Deno.test("fileSupervisorDeps: requests left by an earlier run are removed before supervising", async () => {
  await using dir = await makeTempDaemonDir();
  await Deno.writeTextFile(join(dir.path, "stop-requested"), "");
  await Deno.writeTextFile(join(dir.path, "restart-requested"), "");
  const { log } = await setUp(dir.path);
  await using _ = log;
  assertEquals(await exists(join(dir.path, "stop-requested")), false);
  assertEquals(await exists(join(dir.path, "restart-requested")), false);
});

Deno.test("fileSupervisorDeps: a stop or restart request file is taken and passed on", async () => {
  await using dir = await makeTempDaemonDir();
  const { paths, log, deps } = await setUp(dir.path);
  await using _ = log;
  const { seen, requests } = recorder();
  const unwatch = deps.watch(requests);
  try {
    await Deno.writeTextFile(paths.restartRequestPath, "");
    await waitFor(() => seen.includes("restart"), "the restart request");
    await Deno.writeTextFile(paths.stopRequestPath, "");
    await waitFor(
      () => seen.includes("stop: Stop requested"),
      "the stop request",
    );
    assertEquals(await exists(paths.stopRequestPath), false);
    assertEquals(await exists(paths.restartRequestPath), false);
  } finally {
    unwatch();
  }
});

Deno.test("fileSupervisorDeps: the task's console ending is taken as a stop", async () => {
  await using dir = await makeTempDaemonDir();
  let parentAlive = true;
  const { log, deps } = await setUp(dir.path, {
    processStart: (pid) =>
      pid === 3 ? (parentAlive ? "parent" : undefined) : `start-${pid}`,
  });
  await using _ = log;
  const { seen, requests } = recorder();
  const unwatch = deps.watch(requests);
  try {
    parentAlive = false;
    await waitFor(
      () => seen.includes("stop: The task's console ended"),
      "the parent's exit to stop the supervisor",
    );
  } finally {
    unwatch();
  }
});

Deno.test("fileSupervisorDeps: a service, which has no console, watches no parent but still takes request files", async () => {
  await using dir = await makeTempDaemonDir();
  const asked: number[] = [];
  const { paths, log, deps } = await setUp(dir.path, {
    parentPid: undefined,
    processStart: (pid) => {
      asked.push(pid);
      return undefined;
    },
  });
  await using _ = log;
  const { seen, requests } = recorder();
  const unwatch = deps.watch(requests);
  try {
    await Deno.writeTextFile(paths.restartRequestPath, "");
    await waitFor(() => seen.includes("restart"), "the restart request");
    assertEquals(seen, ["restart"]);
    assertEquals(asked, []);
  } finally {
    unwatch();
  }
});

Deno.test("fileSupervisorDeps: the session's stop event stops the supervisor, and unwatching stops listening", async () => {
  await using dir = await makeTempDaemonDir();
  let handler: (() => void) | undefined;
  let unlistened = false;
  const { log, deps } = await setUp(dir.path, {
    listenForStop: (h) => {
      handler = h;
      return () => unlistened = true;
    },
  });
  await using _ = log;
  const { seen, requests } = recorder();
  const unwatch = deps.watch(requests);
  handler!();
  unwatch();
  assertEquals(seen, ["stop: Stop requested"]);
  assertEquals(unlistened, true);
});

Deno.test("fileSupervisorDeps: supervisor lines reach the log once flushed", async () => {
  await using dir = await makeTempDaemonDir();
  const { logPath, log, deps } = await setUp(dir.path);
  await using _ = log;
  deps.log("first");
  deps.log("second");
  await deps.flush();
  const text = await Deno.readTextFile(logPath);
  assertStringIncludes(text, "[supervisor] first\n");
  assertEquals(text.indexOf("first") < text.indexOf("second"), true);
});

Deno.test("fileSupervisorDeps: the pid record is written and removed", async () => {
  await using dir = await makeTempDaemonDir();
  const { paths, log, deps } = await setUp(dir.path);
  await using _ = log;
  await deps.writePidRecord({ supervisorPid: Deno.pid, childPid: 8 });
  assertEquals(
    JSON.parse(await Deno.readTextFile(paths.pidRecordPath)).childPid,
    8,
  );
  await deps.removePidRecord();
  await deps.removePidRecord();
  assertEquals(await exists(paths.pidRecordPath), false);
});

Deno.test("fileSupervisorDeps: sleep ends early when its signal aborts", async () => {
  await using dir = await makeTempDaemonDir();
  const { log, deps } = await setUp(dir.path);
  await using _ = log;
  const abort = new AbortController();
  const slept = deps.sleep(3_600_000, abort.signal);
  abort.abort();
  await slept;
  await deps.sleep(3_600_000, abort.signal);
});

Deno.test("rollLog: rolls a log past the limit, keeps a smaller one and ignores a missing one", async () => {
  await using dir = await makeTempDaemonDir();
  const big = join(dir.path, "big.log");
  const small = join(dir.path, "small.log");
  await Deno.writeTextFile(big, "");
  await Deno.truncate(big, LOG_ROLL_BYTES + 1);
  await Deno.writeTextFile(small, "kept");
  await rollLog(big);
  await rollLog(small);
  await rollLog(join(dir.path, "missing.log"));
  assertEquals(await exists(big), false);
  assertEquals((await Deno.stat(`${big}.1`)).size, LOG_ROLL_BYTES + 1);
  assertEquals(await Deno.readTextFile(small), "kept");
});

Deno.test("fileSupervisorDeps: a log that passes the limit while running is rolled and reopened", async () => {
  await using dir = await makeTempDaemonDir();
  const { logPath, log, deps } = await setUp(dir.path);
  await using _ = log;
  deps.log("x".repeat(LOG_ROLL_BYTES));
  deps.log("after the roll");
  await deps.flush();
  assertEquals((await Deno.stat(`${logPath}.1`)).size > LOG_ROLL_BYTES, true);
  const current = await Deno.readTextFile(logPath);
  assertStringIncludes(current, "after the roll");
  assertEquals(current.length < 1000, true);
});

async function blockRoll(logPath: string): Promise<void> {
  await Deno.mkdir(`${logPath}.1`);
  await Deno.writeTextFile(join(`${logPath}.1`, "keep"), "");
}

Deno.test("fileSupervisorDeps: a roll that cannot rename the log keeps writing to it", async () => {
  await using dir = await makeTempDaemonDir();
  await blockRoll(join(dir.path, "serve.log"));
  const { logPath, log, deps } = await setUp(dir.path);
  await using _ = log;
  deps.log("x".repeat(LOG_ROLL_BYTES));
  deps.log("still written");
  await deps.flush();
  assertStringIncludes(await Deno.readTextFile(logPath), "still written");
});

Deno.test("fileSupervisorDeps: an oversized log that cannot be rolled does not keep the supervisor from starting", async () => {
  await using dir = await makeTempDaemonDir();
  const logPath = join(dir.path, "serve.log");
  await Deno.writeTextFile(logPath, "");
  await Deno.truncate(logPath, LOG_ROLL_BYTES + 1);
  await blockRoll(logPath);
  const { log, deps } = await setUp(dir.path);
  await using _ = log;
  deps.log("started");
  await deps.flush();
  assertEquals((await Deno.stat(logPath)).size > LOG_ROLL_BYTES, true);
});

Deno.test("fileSupervisorDeps: a removed spec stops the supervisor, so one enable or disable missed is not left running", async () => {
  await using dir = await makeTempDaemonDir();
  const { paths, log, deps } = await setUp(dir.path);
  await using _ = log;
  const { seen, requests } = recorder();
  const unwatch = deps.watch(requests);
  try {
    await Deno.remove(paths.specPath);
    await waitFor(
      () => seen.includes("stop: The daemon's spec was removed or replaced"),
      "the removed spec to stop the supervisor",
    );
  } finally {
    unwatch();
  }
});

Deno.test("fileSupervisorDeps: a rewritten spec stops the supervisor that read the old one", async () => {
  await using dir = await makeTempDaemonDir();
  const { paths, log, deps } = await setUp(dir.path);
  await using _ = log;
  const { seen, requests } = recorder();
  const unwatch = deps.watch(requests);
  try {
    await Deno.writeTextFile(paths.specPath, "{}");
    await Deno.utime(paths.specPath, new Date(), new Date(2001, 0, 1));
    await waitFor(
      () => seen.includes("stop: The daemon's spec was removed or replaced"),
      "the rewritten spec to stop the supervisor",
    );
  } finally {
    unwatch();
  }
});

Deno.test("fileSupervisorDeps: the pid record is left alone once another supervisor owns it", async () => {
  await using dir = await makeTempDaemonDir();
  const { paths, log, deps } = await setUp(dir.path);
  await using _ = log;
  await deps.writePidRecord({ supervisorPid: Deno.pid + 1 });
  await deps.removePidRecord();
  assertEquals(await exists(paths.pidRecordPath), true);
  await deps.writePidRecord({ supervisorPid: Deno.pid });
  await deps.removePidRecord();
  assertEquals(await exists(paths.pidRecordPath), false);
});

Deno.test("fileSupervisorDeps: a spec already gone when supervising starts stops the supervisor, even if a new one appears", async () => {
  await using dir = await makeTempDaemonDir();
  const specPath = join(dir.path, "spec.json");
  const log = join(dir.path, "serve.log");
  const deps = await fileSupervisorDeps(
    {
      specPath,
      pidRecordPath: join(dir.path, "pid.json"),
      stopRequestPath: join(dir.path, "stop-requested"),
      restartRequestPath: join(dir.path, "restart-requested"),
      logPath: log,
    },
    primitives(),
  );
  await using _ = { [Symbol.asyncDispose]: () => deps.close() };
  await Deno.writeTextFile(specPath, "{}");
  const { seen, requests } = recorder();
  const unwatch = deps.watch(requests);
  try {
    await waitFor(
      () => seen.includes("stop: The daemon's spec was removed or replaced"),
      "the missing spec to stop the supervisor",
    );
  } finally {
    unwatch();
  }
});
