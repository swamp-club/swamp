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
  ServiceControlManager,
  ServiceDefinition,
} from "./windows_scm.ts";
import {
  ScmError,
  ServiceControl,
  type ServiceProcessStatus,
  ServiceState,
} from "./windows_scm_structs.ts";
import type { WindowsServiceDaemonDeps } from "./windows_service_daemon.ts";

export type StopBehavior = "honors-stop" | "ignores-stop" | "unkillable";

export class FakeScm implements ServiceControlManager {
  readonly services = new Map<
    string,
    { definition: ServiceDefinition; state: number; processId: number }
  >();
  readonly calls: string[] = [];
  readonly refuse = new Map<string, number>();
  stopBehavior: StopBehavior = "honors-stop";
  private nextPid = 700;

  private check(operation: string): void {
    const code = this.refuse.get(operation);
    if (code !== undefined) throw new ScmError(operation, code);
  }

  query(name: string): ServiceProcessStatus | undefined {
    this.check("query");
    const service = this.services.get(name);
    if (service === undefined) return undefined;
    return {
      state: service.state,
      processId: service.processId,
      win32ExitCode: 0,
      serviceExitCode: 0,
    };
  }

  create(definition: ServiceDefinition): void {
    this.calls.push(`create ${definition.name}`);
    this.check("create");
    if (this.services.has(definition.name)) {
      throw new ScmError("CreateServiceW", 1073);
    }
    this.services.set(definition.name, {
      definition,
      state: ServiceState.stopped,
      processId: 0,
    });
  }

  start(name: string): void {
    this.calls.push(`start ${name}`);
    this.check("start");
    const service = this.services.get(name)!;
    service.state = ServiceState.running;
    service.processId = this.nextPid++;
  }

  control(name: string, control: number): void {
    this.calls.push(`control ${name} ${control}`);
    this.check(`control ${control}`);
    const service = this.services.get(name);
    if (service === undefined) throw new ScmError("OpenServiceW", 1060);
    if (
      control === ServiceControl.stop && this.stopBehavior === "honors-stop"
    ) {
      service.state = ServiceState.stopped;
      service.processId = 0;
    }
  }

  remove(name: string): void {
    this.calls.push(`remove ${name}`);
    this.check("remove");
    this.services.delete(name);
  }

  kill(pid: number): void {
    if (this.stopBehavior === "unkillable") throw new Error("access denied");
    for (const service of this.services.values()) {
      if (service.processId === pid) {
        service.state = ServiceState.stopped;
        service.processId = 0;
      }
    }
  }
}

export function setup(baseDir: string) {
  const scm = new FakeScm();
  const processes = new Map<number, string>();
  let clock = 0;
  const state = {
    elevated: true,
    trusted: true,
    unsafeFolder: false,
    recreated: [] as string[],
    kept: [] as string[],
    links: new Map<string, string>(),
  };
  const deps: WindowsServiceDaemonDeps = {
    scm,
    isElevated: () => state.elevated,
    binaryTrust: (binaryPath) =>
      state.trusted ? { trusted: true } : {
        trusted: false,
        path: binaryPath,
        reason: "grant",
        sid: "S-1-5-11",
        mask: 0x2,
      },
    realPath: (path) => Promise.resolve(state.links.get(path) ?? path),
    baseDir: () => baseDir,
    folders: () => ({
      assertRecreatable: () =>
        state.unsafeFolder
          ? Promise.reject(new UserError("a link in the daemon folder"))
          : Promise.resolve(),
      recreate: async (folder) => {
        state.recreated.push(folder);
        await Deno.remove(folder, { recursive: true }).catch(() => {});
        await Deno.mkdir(folder, { recursive: true });
      },
      keep: (folder) => {
        state.kept.push(folder);
        return Promise.resolve();
      },
      assertSafe: () => Promise.resolve(),
    }),
    processStart: (pid) => processes.get(pid),
    kill: (pid) => scm.kill(pid),
    sleep: (ms) => {
      clock += ms;
      return Promise.resolve();
    },
    now: () => clock,
  };
  return { scm, deps, state, processes };
}
