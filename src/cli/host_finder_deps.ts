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

import {
  API_KEY_FILE_ENV,
  readCredentialFile,
} from "../infrastructure/persistence/api_key_source.ts";
import { probeHostProcess } from "../infrastructure/persistence/host_record_file.ts";
import { hostStateLockHeld } from "../infrastructure/persistence/host_state_lock.ts";
import {
  hostedWorkspaceFileOf,
  HostedWorkspaceFileRepository,
} from "../infrastructure/persistence/hosted_workspace_file_repository.ts";
import { writeHostStopRequest } from "../infrastructure/persistence/host_stop_request_file.ts";
import { tryWorkspaceOwnerLock } from "../infrastructure/persistence/workspace_owner_lock.ts";
import { VERSION } from "../infrastructure/runtime/build_info.ts";
import { hostLayout, hostLogFile } from "../serve/host/host_layout.ts";
import {
  readLogTail,
  startDetachedHost,
} from "../serve/host/detached_host_launcher.ts";
import { launchDetachedHost } from "../serve/detached_host_process.ts";
import {
  detachedHostEnv,
  hostApiKeySource,
} from "../serve/host/detached_host_env.ts";
import { isPidOneOnLinux } from "../infrastructure/process/init_process.ts";
import { refuseRootKeyIn } from "../serve/host/root_key_refusal.ts";
import { hostWorkspaceStore } from "../serve/host/workspace_registration.ts";
import { executableReplacedOf } from "../infrastructure/runtime/process_ancestry.ts";
import { readHostStatusRecord } from "../serve/host/host_status.ts";
import {
  HOST_RESTART_STOP_TIMEOUT_MS,
  stopHostAndWait,
} from "../serve/host/host_stop.ts";
import { ROOT_WORKSPACE_NAME } from "../serve/host/root_workspace.ts";
import type { HostFinderDeps } from "../serve/host/host_finder.ts";

/** whether another process holds the workspace's owner lock; an error reads as held */
async function ownerAlive(stateDir: string, name: string): Promise<boolean> {
  try {
    const lock = await tryWorkspaceOwnerLock(stateDir, name);
    if (lock === null) return true;
    lock.release();
    return false;
  } catch {
    return true;
  }
}

/** the real effects of finding or starting the serve host, over its state folder */
export function createHostFinderDeps(options: {
  /** the command its messages tell the user to run again */
  readonly command: string;
  readonly stateDir: string;
  /** the resolved folders a detached host is pinned to */
  readonly swampHome: string;
  readonly configDir: string;
  readonly shellEnv: Readonly<Record<string, string>>;
  /** what a relative path in the shell's environment is taken from */
  readonly cwd: string;
  /** the command ran with --no-telemetry, which the host and the workspace keep */
  readonly telemetryOff?: boolean;
  readonly signal: AbortSignal;
}): HostFinderDeps {
  const { stateDir, shellEnv, cwd, signal } = options;
  // taken now: once an update renames a new binary over this one, Deno.execPath() names the deleted file
  const execPath = Deno.execPath();
  const repository = new HostedWorkspaceFileRepository(stateDir);
  const readHostRecord = () => readHostStatusRecord(stateDir, probeHostProcess);
  const probeHostLock = () => hostStateLockHeld(stateDir);
  const sleep = (ms: number, abortSignal?: AbortSignal) =>
    new Promise<void>((done, fail) => {
      if (abortSignal?.aborted) return fail(abortSignal.reason);
      const timer = setTimeout(() => {
        abortSignal?.removeEventListener("abort", onAbort);
        done();
      }, ms);
      const onAbort = () => {
        clearTimeout(timer);
        fail(abortSignal!.reason);
      };
      abortSignal?.addEventListener("abort", onAbort, { once: true });
    });
  const now = () => new Date();
  const hostLogPath = hostLogFile(stateDir);
  const keySource = hostApiKeySource(shellEnv, { os: Deno.build.os, cwd });
  return {
    command: options.command,
    stateDir,
    version: VERSION,
    readHostRecord,
    probeHostLock,
    refuseHostRoot: () => {
      const dirs = {
        configDir: options.configDir,
        dataDir: options.swampHome,
      };
      return refuseRootKeyIn(hostLayout(dirs), hostWorkspaceStore(dirs));
    },
    pidOne: isPidOneOnLinux({ os: Deno.build.os, pid: Deno.pid }),
    bareApiKey: keySource.kind === "bare-key",
    checkHostKeyFile: () => {
      // read only to refuse what the host's account gate would; the value is dropped
      if (keySource.kind === "key-file") {
        readCredentialFile(keySource.path, API_KEY_FILE_ENV);
      }
    },
    executableReplaced: (pid) => executableReplacedOf(pid) === true,
    startDetachedHost: () =>
      startDetachedHost({
        version: VERSION,
        readHostRecord,
        probeHostLock,
        launch: () =>
          launchDetachedHost({
            execPath,
            env: detachedHostEnv(shellEnv, {
              os: Deno.build.os,
              cwd,
              swampHome: options.swampHome,
              configDir: options.configDir,
              telemetryOff: options.telemetryOff,
            }),
            cwd: options.swampHome,
          }),
        readLogTail: () => readLogTail(hostLogPath),
        sleep,
        now,
        signal,
      }),
    activeWorkspacesBesideRoot: async () => {
      const active: string[] = [];
      try {
        for await (const entry of Deno.readDir(stateDir)) {
          const file = hostedWorkspaceFileOf(entry.name);
          if (file?.kind !== "wanted" || file.name === ROOT_WORKSPACE_NAME) {
            continue;
          }
          const read = await repository.findByName(file.name);
          if (read.kind === "absent") continue;
          // a wanted file that cannot be read may be active
          if (read.kind === "found") {
            if (read.workspace.wanted !== "active") continue;
            // an attached workspace runs only while its owner lives, whose lock dies with it
            if (
              read.workspace.start === "attached" &&
              !await ownerAlive(stateDir, file.name)
            ) continue;
          }
          active.push(file.name);
        }
      } catch (error) {
        if (!(error instanceof Deno.errors.NotFound)) throw error;
      }
      return active;
    },
    stopHost: (reason, expectPid) =>
      stopHostAndWait(reason, HOST_RESTART_STOP_TIMEOUT_MS, {
        readRecord: readHostRecord,
        requestStop: (why) => writeHostStopRequest(stateDir, why),
        sleep: (ms) => sleep(ms, signal),
        now: () => Date.now(),
      }, expectPid),
    hostLogPath,
    readHostLogTail: () => readLogTail(hostLogPath),
    sleep,
    now,
    signal,
  };
}
