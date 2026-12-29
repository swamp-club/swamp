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

import { UserError } from "../../domain/errors.ts";
import type {
  ServiceRestartOutcome,
  ServiceScheduler,
  ServiceStatus,
} from "../../domain/serve/service_scheduler.ts";
import {
  defaultWindowsServiceDaemonDeps,
  type ServiceDaemonState,
  WindowsServiceDaemon,
  type WindowsServiceDaemonDeps,
} from "./windows_service_daemon.ts";
import type { WindowsTaskJob } from "./windows_task_service_scheduler.ts";

export function serviceDaemonStatus(state: ServiceDaemonState): ServiceStatus {
  if (!state.installed && !state.registered) {
    return { enabled: false, running: false };
  }
  return {
    enabled: state.installed,
    running: state.running,
    ...(state.pid === undefined ? {} : { pid: state.pid }),
    logPath: state.logPath,
    ...(state.installed ? {} : { leftover: true }),
  };
}

export class WindowsServiceScheduler<C> implements ServiceScheduler<C> {
  private readonly daemon: WindowsServiceDaemon;

  constructor(
    private readonly job: WindowsTaskJob<C>,
    deps: WindowsServiceDaemonDeps = defaultWindowsServiceDaemonDeps(),
  ) {
    this.daemon = new WindowsServiceDaemon(job.name, job.description, deps);
  }

  requireElevatedToEnable(): void {
    this.daemon.requireElevatedToEnable();
  }

  async enable(config: C): Promise<void> {
    await this.daemon.install(this.job.launch(config));
  }

  async disable(): Promise<void> {
    await this.daemon.uninstall();
  }

  async status(): Promise<ServiceStatus> {
    return serviceDaemonStatus(await this.daemon.state());
  }

  async restart(): Promise<ServiceRestartOutcome> {
    return await this.daemon.restartChild();
  }
}

interface InstalledProbe {
  readonly enabled: boolean;
  readonly running: boolean;
  readonly leftover?: boolean;
}

function isPresent(status: InstalledProbe): boolean {
  return status.enabled || status.running || status.leftover === true;
}

export interface OtherKind<S extends InstalledProbe> {
  readonly kind: "user" | "system";
  status(): Promise<S>;
  /** the command that removes it, named in the refusal */
  readonly disableCommand: string;
}

/**
 * A sign-in task and a service of the same daemon would bind the same port
 * and fire the same schedules twice, so enable refuses while the other kind
 * is installed, and status names it.
 */
export class WindowsExclusiveScheduler<
  C,
  S extends InstalledProbe & { alsoInstalledAs?: "user" | "system" },
  R,
> {
  constructor(
    private readonly daemon: string,
    /** the kind this mode installs; the other is only checked */
    readonly primary: {
      enable(config: C): Promise<void>;
      disable(): Promise<void>;
      status(): Promise<S>;
      restart(): Promise<R>;
      requireElevatedToEnable?(): void;
    },
    private readonly other: OtherKind<S>,
  ) {}

  /** for a caller that changes things before enable, such as the host's earlier disable */
  async assertCanEnable(): Promise<void> {
    this.primary.requireElevatedToEnable?.();
    if (isPresent(await this.other.status())) {
      throw new UserError(
        `The ${this.daemon} is already installed as a ${
          this.other.kind === "user"
            ? "per-user sign-in task"
            : "system-wide Windows service"
        }, and both would run at once. Remove it first with ${this.other.disableCommand}, then run enable again.`,
      );
    }
  }

  async enable(config: C): Promise<void> {
    await this.assertCanEnable();
    await this.primary.enable(config);
  }

  async disable(): Promise<void> {
    await this.primary.disable();
  }

  async status(): Promise<S> {
    const status = await this.primary.status();
    const other = await this.other.status().catch(() => undefined);
    return other !== undefined && isPresent(other)
      ? { ...status, alsoInstalledAs: this.other.kind }
      : status;
  }

  async restart(): Promise<R> {
    return await this.primary.restart();
  }
}
