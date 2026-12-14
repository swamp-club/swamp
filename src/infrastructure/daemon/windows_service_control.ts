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

import type { ServiceStatusSink } from "./windows_scm.ts";
import {
  SERVICE_ACCEPT_PRESHUTDOWN,
  SERVICE_ACCEPT_STOP,
  SERVICE_CONTROL_RESTART_CHILD,
  ServiceControl,
  ServiceState,
} from "./windows_scm_structs.ts";
import type {
  SupervisorDeps,
  SupervisorRequests,
} from "./windows_daemon_supervisor.ts";

export const START_WAIT_HINT_MS = 30_000;
export const STOP_CHECKPOINT_MS = 1000;

export interface ServiceTimers {
  setInterval(fn: () => void, ms: number): unknown;
  clearInterval(id: unknown): void;
}

const realTimers: ServiceTimers = {
  setInterval: (fn, ms) => setInterval(fn, ms),
  clearInterval: (id) => clearInterval(id as ReturnType<typeof setInterval>),
};

/** what this process last told the SCM, so an interrogate can repeat it */
export class ServiceStatusReporter {
  private state: number = ServiceState.startPending;
  private checkPoint = 0;
  private waitHintMs = START_WAIT_HINT_MS;
  private ticker: unknown;

  constructor(
    private readonly sink: ServiceStatusSink,
    /** the spec's stop timeout plus the margin disable allows */
    private readonly stopWaitHintMs: number,
    private readonly timers: ServiceTimers = realTimers,
  ) {}

  private send(exitCode = 0): void {
    const accepting = this.state === ServiceState.running;
    this.sink({
      state: this.state,
      controlsAccepted: accepting
        ? SERVICE_ACCEPT_STOP | SERVICE_ACCEPT_PRESHUTDOWN
        : 0,
      exitCode,
      checkPoint: this.checkPoint,
      waitHintMs: this.waitHintMs,
    });
  }

  startPending(): void {
    this.state = ServiceState.startPending;
    this.checkPoint = 1;
    this.waitHintMs = START_WAIT_HINT_MS;
    this.send();
  }

  running(): void {
    if (this.state !== ServiceState.startPending) return;
    this.state = ServiceState.running;
    this.checkPoint = 0;
    this.waitHintMs = 0;
    this.send();
  }

  /** the SCM fails a pending stop whose checkpoint stalls past its wait hint, so it advances while the child drains */
  stopPending(): void {
    if (
      this.state === ServiceState.stopPending ||
      this.state === ServiceState.stopped
    ) {
      return;
    }
    this.state = ServiceState.stopPending;
    this.checkPoint = 1;
    this.waitHintMs = this.stopWaitHintMs;
    this.send();
    this.ticker = this.timers.setInterval(() => {
      this.checkPoint++;
      this.send();
    }, STOP_CHECKPOINT_MS);
  }

  stopped(exitCode: number): void {
    if (this.ticker !== undefined) this.timers.clearInterval(this.ticker);
    this.ticker = undefined;
    this.state = ServiceState.stopped;
    this.checkPoint = 0;
    this.waitHintMs = 0;
    this.send(exitCode);
  }

  interrogate(): void {
    this.send();
  }
}

/**
 * SCM controls as supervisor requests. Controls can arrive before the
 * supervisor subscribes; a stop is then held and delivered on subscribe.
 */
export class ServiceControlRouter {
  private requests: SupervisorRequests | undefined;
  private pendingStop: string | undefined;

  constructor(private readonly reporter: ServiceStatusReporter) {}

  handle(control: number): void {
    switch (control) {
      case ServiceControl.stop:
        this.stop("Stop requested by the Service Control Manager");
        return;
      case ServiceControl.preshutdown:
      case ServiceControl.shutdown:
        this.stop("Windows is shutting down");
        return;
      case SERVICE_CONTROL_RESTART_CHILD:
        this.requests?.restart();
        return;
      case ServiceControl.interrogate:
        this.reporter.interrogate();
        return;
    }
  }

  private stop(reason: string): void {
    this.reporter.stopPending();
    if (this.requests === undefined) this.pendingStop ??= reason;
    else this.requests.stop(reason);
  }

  subscribe(requests: SupervisorRequests): () => void {
    this.requests = requests;
    if (this.pendingStop !== undefined) requests.stop(this.pendingStop);
    return () => {
      this.requests = undefined;
    };
  }
}

/**
 * Supervisor deps that also take SCM controls, and report RUNNING once the
 * first pid record is written, so superviseDaemon itself never sees the SCM.
 */
export function serviceSupervisorDeps<D extends SupervisorDeps>(
  deps: D,
  reporter: ServiceStatusReporter,
  router: ServiceControlRouter,
): D {
  return {
    ...deps,
    watch(requests) {
      const unwatchFiles = deps.watch(requests);
      const unwatchScm = router.subscribe(requests);
      return () => {
        unwatchScm();
        unwatchFiles();
      };
    },
    async writePidRecord(record) {
      await deps.writePidRecord(record);
      reporter.running();
    },
  };
}
