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
import { waitFor } from "@swamp-club/swamp-testing";
import type { ProcessJob } from "../process/windows_job.ts";
import {
  OUTPUT_DRAIN_MS,
  STOP_REQUEST_ATTEMPTS,
  STOP_REQUEST_RETRY_MS,
  superviseDaemon,
  type SupervisedChild,
  type SupervisorDeps,
  type SupervisorRequests,
} from "./windows_daemon_supervisor.ts";
import type {
  SupervisorPidRecord,
  SupervisorSpec,
} from "./windows_supervisor_spec.ts";

const spec = (restart: SupervisorSpec["restart"]): SupervisorSpec => ({
  version: 1,
  binaryPath: "swamp.exe",
  args: ["serve"],
  env: {},
  workingDirectory: "repo",
  restart,
  restartDelaySeconds: 10,
  stopTimeoutSeconds: 60,
});

interface FakeChild {
  readonly pid: number;
  exit(code: number): void;
  closeOutput(): void;
}

interface FakeSleep {
  ms: number;
  signal: AbortSignal;
  wake: () => void;
}

/** a supervisor world whose children, requests and sleeps the test drives */
function world(
  options: {
    listening?: (pid: number, attempt: number) => boolean;
    firstRecord?: Promise<void>;
  } = {},
) {
  const children: FakeChild[] = [];
  const stopsSent: number[] = [];
  const killed: number[] = [];
  const attempts = new Map<number, number>();
  const sleeps: FakeSleep[] = [];
  const drains: FakeSleep[] = [];
  const stopWaits: FakeSleep[] = [];
  const jobs: { pid: number; terminated: boolean }[] = [];
  const records: SupervisorPidRecord[] = [];
  const lines: string[] = [];
  const spawnFailures: string[] = [];
  let requests: SupervisorRequests | undefined;
  let removed = false;
  let unwatched = false;
  let nextPid = 100;
  let outputClosesWithExit = true;
  const deps: SupervisorDeps = {
    pid: 7,
    spawn(): SupervisedChild {
      const failure = spawnFailures.shift();
      if (failure !== undefined) throw new Error(failure);
      const pid = nextPid++;
      let exit!: (code: number) => void;
      let closeOutput!: () => void;
      const status = new Promise<number>((resolve) => exit = resolve);
      const output = new Promise<void>((resolve) => closeOutput = resolve);
      const withOutput = outputClosesWithExit;
      children.push({
        pid,
        exit: (code) => {
          exit(code);
          if (withOutput) closeOutput();
        },
        closeOutput,
      });
      return { pid, status, output };
    },
    attachJob(pid): ProcessJob {
      const job = { pid, terminated: false };
      jobs.push(job);
      return { terminate: () => job.terminated = true, release: () => {} };
    },
    processStart: (pid) => `start-${pid}`,
    watch(r) {
      requests = r;
      return () => unwatched = true;
    },
    requestStop(pid) {
      const attempt = (attempts.get(pid) ?? 0) + 1;
      attempts.set(pid, attempt);
      const reached = options.listening?.(pid, attempt) ?? true;
      if (reached) stopsSent.push(pid);
      return reached;
    },
    kill: (pid) => killed.push(pid),
    writePidRecord: (record) => {
      records.push(record);
      return records.length === 1 && options.firstRecord !== undefined
        ? options.firstRecord
        : Promise.resolve();
    },
    removePidRecord: () => {
      removed = true;
      return Promise.resolve();
    },
    sleep(ms, signal) {
      if (ms === STOP_REQUEST_RETRY_MS) return Promise.resolve();
      return new Promise((resolve) => {
        if (signal.aborted) return resolve();
        const wake = () => resolve();
        signal.addEventListener("abort", wake, { once: true });
        const kind = ms === OUTPUT_DRAIN_MS
          ? drains
          : ms === 60_000
          ? stopWaits
          : sleeps;
        kind.push({ ms, signal, wake });
      });
    },
    log: (message) => lines.push(message),
  };
  return {
    deps,
    children,
    stopsSent,
    killed,
    attempts,
    sleeps,
    drains,
    stopWaits,
    jobs,
    records,
    lines,
    spawnFailures,
    holdOutputOpen: () => outputClosesWithExit = false,
    requests: () => requests!,
    removed: () => removed,
    unwatched: () => unwatched,
  };
}

Deno.test("superviseDaemon: a stop request stops the child gracefully and ends with 0", async () => {
  const w = world();
  const done = superviseDaemon(spec("always"), w.deps);
  await waitFor(() => w.records.length === 2, "records to reach 2");
  assertEquals(w.records[0], { supervisorPid: 7, supervisorStart: "start-7" });
  assertEquals(w.records[1], {
    supervisorPid: 7,
    supervisorStart: "start-7",
    childPid: 100,
    childStart: "start-100",
  });
  w.requests().stop("Stop requested");
  assertEquals(w.stopsSent, [100]);
  w.children[0].exit(0);
  assertEquals(await done, 0);
  assertEquals(w.children.length, 1);
  assertEquals(w.removed(), true);
  assertEquals(w.unwatched(), true);
});

Deno.test("superviseDaemon: a crash restarts the child after the restart delay", async () => {
  const w = world();
  const done = superviseDaemon(spec("always"), w.deps);
  await waitFor(() => w.children.length === 1, "children to reach 1");
  w.children[0].exit(1);
  await waitFor(() => w.sleeps.length === 1, "sleeps to reach 1");
  assertEquals(w.sleeps[0].ms, 10_000);
  assertEquals(w.children.length, 1);
  w.sleeps[0].wake();
  await waitFor(() => w.children.length === 2, "children to reach 2");
  w.requests().stop("Stop requested");
  w.children[1].exit(0);
  assertEquals(await done, 0);
});

Deno.test("superviseDaemon: serve's lost-lead exit 75 is restarted like any failure, and a stop then exits 0", async () => {
  const w = world();
  const done = superviseDaemon(spec("always"), w.deps);
  await waitFor(() => w.children.length === 1, "children to reach 1");
  w.children[0].exit(75);
  await waitFor(() => w.sleeps.length === 1, "sleeps to reach 1");
  w.requests().stop("Stop requested");
  assertEquals(await done, 0);
  assertEquals(w.children.length, 1);
});

Deno.test("superviseDaemon: a restart request respawns the child at once, without the delay", async () => {
  const w = world();
  const done = superviseDaemon(spec("on-failure"), w.deps);
  await waitFor(() => w.children.length === 1, "children to reach 1");
  w.requests().restart();
  assertEquals(w.stopsSent, [100]);
  w.children[0].exit(0);
  await waitFor(() => w.children.length === 2, "children to reach 2");
  assertEquals(w.sleeps.length, 0);
  w.requests().stop("Stop requested");
  w.children[1].exit(0);
  assertEquals(await done, 0);
});

Deno.test("superviseDaemon: a restart request during the restart delay ends the wait", async () => {
  const w = world();
  const done = superviseDaemon(spec("always"), w.deps);
  await waitFor(() => w.children.length === 1, "children to reach 1");
  w.children[0].exit(1);
  await waitFor(() => w.sleeps.length === 1, "sleeps to reach 1");
  w.requests().restart();
  await waitFor(() => w.children.length === 2, "children to reach 2");
  w.requests().stop("Stop requested");
  w.children[1].exit(0);
  assertEquals(await done, 0);
});

Deno.test("superviseDaemon: a stop during the restart delay ends the supervisor without another child", async () => {
  const w = world();
  const done = superviseDaemon(spec("always"), w.deps);
  await waitFor(() => w.children.length === 1, "children to reach 1");
  w.children[0].exit(3);
  await waitFor(() => w.sleeps.length === 1, "sleeps to reach 1");
  w.requests().stop("The task's console ended");
  assertEquals(await done, 0);
  assertEquals(w.children.length, 1);
  assertEquals(w.stopsSent, []);
});

Deno.test("superviseDaemon: a second stop request while draining sends nothing more", async () => {
  const w = world();
  const done = superviseDaemon(spec("always"), w.deps);
  await waitFor(() => w.children.length === 1, "children to reach 1");
  w.requests().stop("Stop requested");
  w.requests().stop("Stop requested");
  w.requests().restart();
  assertEquals(w.stopsSent, [100]);
  w.children[0].exit(0);
  assertEquals(await done, 0);
});

Deno.test("superviseDaemon: on-failure leaves a worker that exited 0 stopped", async () => {
  const w = world();
  const done = superviseDaemon(spec("on-failure"), w.deps);
  await waitFor(() => w.children.length === 1, "children to reach 1");
  w.children[0].exit(0);
  assertEquals(await done, 0);
  assertEquals(w.children.length, 1);
});

Deno.test("superviseDaemon: always restarts a serve that exited 0 on its own", async () => {
  const w = world();
  const done = superviseDaemon(spec("always"), w.deps);
  await waitFor(() => w.children.length === 1, "children to reach 1");
  w.children[0].exit(0);
  await waitFor(() => w.sleeps.length === 1, "sleeps to reach 1");
  w.requests().stop("Stop requested");
  assertEquals(await done, 0);
});

Deno.test("superviseDaemon: each child is put in a job that is closed once it exits", async () => {
  const w = world();
  const done = superviseDaemon(spec("always"), w.deps);
  await waitFor(() => w.jobs.length === 1, "jobs to reach 1");
  assertEquals(w.jobs[0], { pid: 100, terminated: false });
  w.requests().stop("Stop requested");
  w.children[0].exit(0);
  await done;
  assertEquals(w.jobs[0].terminated, true);
});

Deno.test("superviseDaemon: a requested stop exits 0 whatever the child's code, so Task Scheduler does not restart the task", async () => {
  const w = world();
  const done = superviseDaemon(spec("always"), w.deps);
  await waitFor(() => w.children.length === 1, "children to reach 1");
  w.requests().stop("Stop requested");
  w.children[0].exit(3);
  assertEquals(await done, 0);
  assertEquals(w.lines.includes("Stopped with exit code 3"), true);
});

Deno.test("superviseDaemon: a spawn that throws is logged and retried after the restart delay", async () => {
  const w = world();
  w.spawnFailures.push("The system cannot find the path specified.");
  const done = superviseDaemon(spec("on-failure"), w.deps);
  await waitFor(() => w.sleeps.length === 1, "sleeps to reach 1");
  assertEquals(w.children.length, 0);
  assertEquals(
    w.lines[0],
    "Could not start swamp.exe: The system cannot find the path specified.; retrying in 10 s",
  );
  w.sleeps[0].wake();
  await waitFor(() => w.children.length === 1, "children to reach 1");
  w.requests().stop("Stop requested");
  w.children[0].exit(0);
  assertEquals(await done, 0);
});

Deno.test("superviseDaemon: a stop while waiting to retry a failed spawn ends the supervisor", async () => {
  const w = world();
  w.spawnFailures.push("missing");
  const done = superviseDaemon(spec("always"), w.deps);
  await waitFor(() => w.sleeps.length === 1, "sleeps to reach 1");
  w.requests().stop("Stop requested");
  assertEquals(await done, 0);
  assertEquals(w.children.length, 0);
  assertEquals(w.removed(), true);
});

Deno.test("superviseDaemon: a child not yet listening is asked again, not killed", async () => {
  const w = world({ listening: (_pid, attempt) => attempt >= 3 });
  const done = superviseDaemon(spec("always"), w.deps);
  await waitFor(() => w.children.length === 1, "children to reach 1");
  w.requests().stop("Stop requested");
  await waitFor(() => w.stopsSent.length === 1, "the stop to reach the child");
  assertEquals(w.attempts.get(100), 3);
  assertEquals(w.killed, []);
  w.children[0].exit(0);
  assertEquals(await done, 0);
});

Deno.test("superviseDaemon: a child that never listens is killed once the stop attempts run out", async () => {
  const w = world({ listening: () => false });
  const done = superviseDaemon(spec("always"), w.deps);
  await waitFor(() => w.children.length === 1, "children to reach 1");
  w.requests().stop("Stop requested");
  await waitFor(() => w.killed.length === 1, "the child to be killed");
  assertEquals(w.killed, [100]);
  assertEquals(w.attempts.get(100), STOP_REQUEST_ATTEMPTS);
  w.children[0].exit(1);
  assertEquals(await done, 0);
});

Deno.test("superviseDaemon: the job is closed when the child exits, before its output is waited for", async () => {
  const w = world();
  w.holdOutputOpen();
  const done = superviseDaemon(spec("always"), w.deps);
  await waitFor(() => w.children.length === 1, "children to reach 1");
  w.children[0].exit(1);
  await waitFor(() => w.drains.length === 1, "the output wait to start");
  assertEquals(w.jobs[0].terminated, true);
  assertEquals(w.sleeps.length, 0);
  w.drains[0].wake();
  await waitFor(() => w.sleeps.length === 1, "the restart delay to start");
  assertEquals(
    w.lines.includes("Output of pid 100 is still open; not waiting for it"),
    true,
  );
  w.requests().stop("Stop requested");
  assertEquals(await done, 0);
});

Deno.test("superviseDaemon: the supervisor is recorded before its first spawn, so disable can find it when the spawn fails", async () => {
  const w = world();
  w.spawnFailures.push("missing");
  const done = superviseDaemon(spec("always"), w.deps);
  await waitFor(() => w.sleeps.length === 1, "the retry delay to start");
  assertEquals(w.records, [{ supervisorPid: 7, supervisorStart: "start-7" }]);
  w.requests().stop("Stop requested");
  assertEquals(await done, 0);
});

Deno.test("superviseDaemon: a child that took the stop but is still stopping after the stop timeout is ended", async () => {
  const w = world();
  const done = superviseDaemon(spec("on-failure"), w.deps);
  await waitFor(() => w.children.length === 1, "children to reach 1");
  w.requests().restart();
  await waitFor(() => w.stopWaits.length === 1, "the stop timeout to start");
  assertEquals(w.killed, []);
  w.stopWaits[0].wake();
  await waitFor(() => w.killed.length === 1, "the child to be ended");
  assertEquals(w.killed, [100]);
  w.children[0].exit(1);
  await waitFor(() => w.children.length === 2, "the restart");
  w.requests().stop("Stop requested");
  w.children[1].exit(0);
  assertEquals(await done, 0);
});

Deno.test("superviseDaemon: the log names the subcommand, never the arguments that may carry secrets", async () => {
  const cases: [string[], string][] = [
    [["serve", "--repo-dir", "r", "--webhook", "gh:deploy:s3cr3t"], "serve"],
    [["serve", "host", "--config-dir", "c"], "serve host"],
    [["worker", "connect", "wss://o", "--token", "a.b"], "worker connect"],
  ];
  for (const [args, command] of cases) {
    const w = world();
    const done = superviseDaemon({ ...spec("always"), args }, w.deps);
    await waitFor(() => w.children.length === 1, "children to reach 1");
    assertEquals(w.lines.includes(`Started ${command} as pid 100`), true);
    assertEquals(w.lines.some((line) => line.includes("s3cr3t")), false);
    assertEquals(w.lines.some((line) => line.includes("a.b")), false);
    w.requests().stop("Stop requested");
    w.children[0].exit(0);
    await done;
  }
});

Deno.test("superviseDaemon: a stop that arrives before the first spawn starts no child", async () => {
  let release!: () => void;
  const w = world({ firstRecord: new Promise((resolve) => release = resolve) });
  const done = superviseDaemon(spec("always"), w.deps);
  await waitFor(() => w.records.length === 1, "the supervisor's own record");
  w.requests().stop("Stop requested");
  release();
  assertEquals(await done, 0);
  assertEquals(w.children.length, 0);
  assertEquals(w.lines.includes("Stopped before the daemon started"), true);
});
