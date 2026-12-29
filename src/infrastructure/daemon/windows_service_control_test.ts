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
import {
  SERVICE_ACCEPT_PRESHUTDOWN,
  SERVICE_ACCEPT_STOP,
  SERVICE_CONTROL_RESTART_CHILD,
  ServiceControl,
  ServiceState,
  type ServiceStatusRecord,
} from "./windows_scm_structs.ts";
import {
  ServiceControlRouter,
  ServiceStatusReporter,
  serviceSupervisorDeps,
  type ServiceTimers,
  START_WAIT_HINT_MS,
} from "./windows_service_control.ts";
import type {
  SupervisorDeps,
  SupervisorRequests,
} from "./windows_daemon_supervisor.ts";

class FakeTimers implements ServiceTimers {
  private next = 1;
  readonly active = new Map<number, () => void>();
  setInterval(fn: () => void): number {
    const id = this.next++;
    this.active.set(id, fn);
    return id;
  }
  clearInterval(id: unknown): void {
    this.active.delete(id as number);
  }
  tick(): void {
    for (const fn of this.active.values()) fn();
  }
}

function reporterWithLog(stopWaitHintMs = 70_000) {
  const sent: ServiceStatusRecord[] = [];
  const timers = new FakeTimers();
  const reporter = new ServiceStatusReporter(
    (status) => sent.push(status),
    stopWaitHintMs,
    timers,
  );
  return { sent, timers, reporter };
}

function recordingRequests() {
  const calls: string[] = [];
  const requests: SupervisorRequests = {
    stop: (reason) => calls.push(`stop:${reason}`),
    restart: () => calls.push("restart"),
  };
  return { calls, requests };
}

Deno.test("ServiceStatusReporter: start pending accepts no controls, running accepts stop and preshutdown", () => {
  const { sent, reporter } = reporterWithLog();
  reporter.startPending();
  reporter.running();
  assertEquals(sent.map((s) => [s.state, s.controlsAccepted]), [
    [ServiceState.startPending, 0],
    [
      ServiceState.running,
      SERVICE_ACCEPT_STOP | SERVICE_ACCEPT_PRESHUTDOWN,
    ],
  ]);
  assertEquals(sent[0].waitHintMs, START_WAIT_HINT_MS);
});

Deno.test("ServiceStatusReporter: running is reported once, however many pid records follow", () => {
  const { sent, reporter } = reporterWithLog();
  reporter.startPending();
  reporter.running();
  reporter.running();
  assertEquals(sent.length, 2);
});

Deno.test("ServiceStatusReporter: a pending stop carries the stop wait hint and advances its checkpoint until stopped", () => {
  const { sent, timers, reporter } = reporterWithLog(70_000);
  reporter.startPending();
  reporter.running();
  reporter.stopPending();
  timers.tick();
  timers.tick();
  reporter.stopped(0);
  timers.tick();
  const pending = sent.filter((s) => s.state === ServiceState.stopPending);
  assertEquals(pending.map((s) => s.checkPoint), [1, 2, 3]);
  assertEquals(pending.every((s) => s.waitHintMs === 70_000), true);
  assertEquals(sent.at(-1)?.state, ServiceState.stopped);
  assertEquals(timers.active.size, 0);
});

Deno.test("ServiceStatusReporter: a second stop does not restart the checkpoint", () => {
  const { sent, reporter } = reporterWithLog();
  reporter.startPending();
  reporter.running();
  reporter.stopPending();
  reporter.stopPending();
  assertEquals(
    sent.filter((s) => s.state === ServiceState.stopPending).length,
    1,
  );
});

Deno.test("ServiceStatusReporter: a failed exit is reported in SERVICE_STOPPED so recovery restarts it", () => {
  const { sent, reporter } = reporterWithLog();
  reporter.startPending();
  reporter.stopped(3);
  assertEquals(sent.at(-1), {
    state: ServiceState.stopped,
    controlsAccepted: 0,
    exitCode: 3,
    checkPoint: 0,
    waitHintMs: 0,
  });
});

Deno.test("ServiceControlRouter: stop and preshutdown stop the supervisor and report a pending stop", () => {
  for (
    const [control, reason] of [
      [ServiceControl.stop, "Stop requested by the Service Control Manager"],
      [ServiceControl.preshutdown, "Windows is shutting down"],
    ] as const
  ) {
    const { sent, reporter } = reporterWithLog();
    reporter.startPending();
    reporter.running();
    const router = new ServiceControlRouter(reporter);
    const { calls, requests } = recordingRequests();
    router.subscribe(requests);
    router.handle(control);
    assertEquals(calls, [`stop:${reason}`]);
    assertEquals(sent.at(-1)?.state, ServiceState.stopPending);
  }
});

Deno.test("ServiceControlRouter: the user-defined control restarts the child", () => {
  const { reporter } = reporterWithLog();
  const router = new ServiceControlRouter(reporter);
  const { calls, requests } = recordingRequests();
  router.subscribe(requests);
  router.handle(SERVICE_CONTROL_RESTART_CHILD);
  assertEquals(calls, ["restart"]);
});

Deno.test("ServiceControlRouter: interrogate repeats the last status", () => {
  const { sent, reporter } = reporterWithLog();
  reporter.startPending();
  reporter.running();
  const router = new ServiceControlRouter(reporter);
  router.handle(ServiceControl.interrogate);
  assertEquals(sent.length, 3);
  assertEquals(sent[2], sent[1]);
});

Deno.test("ServiceControlRouter: a stop before the supervisor subscribes is delivered on subscribe", () => {
  const { reporter } = reporterWithLog();
  const router = new ServiceControlRouter(reporter);
  router.handle(ServiceControl.stop);
  const { calls, requests } = recordingRequests();
  router.subscribe(requests);
  assertEquals(calls, ["stop:Stop requested by the Service Control Manager"]);
});

Deno.test("serviceSupervisorDeps: reports running after the first pid record is written, not before", async () => {
  const { sent, reporter } = reporterWithLog();
  reporter.startPending();
  const order: string[] = [];
  const base = {
    writePidRecord: () => {
      order.push(`write:${sent.at(-1)?.state}`);
      return Promise.resolve();
    },
    watch: () => () => {},
  } as unknown as SupervisorDeps;
  const deps = serviceSupervisorDeps(
    base,
    reporter,
    new ServiceControlRouter(reporter),
  );
  await deps.writePidRecord({ supervisorPid: 1 });
  assertEquals(order, [`write:${ServiceState.startPending}`]);
  assertEquals(sent.at(-1)?.state, ServiceState.running);
});

Deno.test("serviceSupervisorDeps: watches the request files and the SCM, and stops watching both", () => {
  const { reporter } = reporterWithLog();
  const router = new ServiceControlRouter(reporter);
  let fileWatchers = 0;
  const base = {
    writePidRecord: () => Promise.resolve(),
    watch: () => {
      fileWatchers++;
      return () => fileWatchers--;
    },
  } as unknown as SupervisorDeps;
  const deps = serviceSupervisorDeps(base, reporter, router);
  const { calls, requests } = recordingRequests();
  const unwatch = deps.watch(requests);
  assertEquals(fileWatchers, 1);
  router.handle(SERVICE_CONTROL_RESTART_CHILD);
  unwatch();
  router.handle(SERVICE_CONTROL_RESTART_CHILD);
  assertEquals(calls, ["restart"]);
  assertEquals(fileWatchers, 0);
});
