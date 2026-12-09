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
  logPath: "serve.log",
  restart,
  restartDelaySeconds: 10,
  stopTimeoutSeconds: 60,
});

interface FakeChild {
  readonly pid: number;
  exit(code: number): void;
}

/** a supervisor world whose children, requests and sleeps the test drives */
function world() {
  const children: FakeChild[] = [];
  const stopsSent: number[] = [];
  const sleeps: { ms: number; signal: AbortSignal; wake: () => void }[] = [];
  const jobs: { pid: number; terminated: boolean }[] = [];
  const records: SupervisorPidRecord[] = [];
  const lines: string[] = [];
  let requests: SupervisorRequests | undefined;
  let removed = false;
  let unwatched = false;
  let nextPid = 100;
  const deps: SupervisorDeps = {
    pid: 7,
    spawn(): SupervisedChild {
      const pid = nextPid++;
      let exit!: (code: number) => void;
      const exited = new Promise<number>((resolve) => exit = resolve);
      children.push({ pid, exit });
      return { pid, exited };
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
    sendStop: (pid) => stopsSent.push(pid),
    writePidRecord: (record) => {
      records.push(record);
      return Promise.resolve();
    },
    removePidRecord: () => {
      removed = true;
      return Promise.resolve();
    },
    sleep(ms, signal) {
      return new Promise((resolve) => {
        const wake = () => resolve();
        signal.addEventListener("abort", wake, { once: true });
        sleeps.push({ ms, signal, wake });
      });
    },
    log: (message) => lines.push(message),
  };
  return {
    deps,
    children,
    stopsSent,
    sleeps,
    jobs,
    records,
    lines,
    requests: () => requests!,
    removed: () => removed,
    unwatched: () => unwatched,
  };
}

Deno.test("superviseDaemon: a stop request stops the child gracefully and ends with its exit code", async () => {
  const w = world();
  const done = superviseDaemon(spec("always"), w.deps);
  await waitFor(() => w.records.length === 1, "records to reach 1");
  assertEquals(w.records[0], {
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

Deno.test("superviseDaemon: serve's lost-lead exit 75 is restarted like any failure", async () => {
  const w = world();
  const done = superviseDaemon(spec("always"), w.deps);
  await waitFor(() => w.children.length === 1, "children to reach 1");
  w.children[0].exit(75);
  await waitFor(() => w.sleeps.length === 1, "sleeps to reach 1");
  w.requests().stop("Stop requested");
  assertEquals(await done, 75);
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
  assertEquals(await done, 3);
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
