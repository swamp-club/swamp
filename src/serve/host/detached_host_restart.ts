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

import type { HostRecordView } from "../../domain/serve/attached_start.ts";
import { markErrorPaths } from "../../domain/errors.ts";
import type { HostStopReason } from "../../domain/serve/host_record.ts";
import type { DaemonRestartOutcome } from "../../infrastructure/update/daemon_restart.ts";
import type { AttachedEnvRead } from "./attached_env_file.ts";
import { resolve } from "@std/path";
import { probeHostProcess } from "../../infrastructure/persistence/host_record_file.ts";
import { hostStateLockHeld } from "../../infrastructure/persistence/host_state_lock.ts";
import { writeHostStopRequest } from "../../infrastructure/persistence/host_stop_request_file.ts";
import {
  getSwampConfigDir,
  getSwampDataDir,
} from "../../infrastructure/persistence/paths.ts";
import { VERSION } from "../../infrastructure/runtime/build_info.ts";
import { inAutoupdateUnit } from "../../infrastructure/update/systemd_scheduler.ts";
import { isNewerCalVer } from "../../domain/update/calver.ts";
import { checkFileNotBroadlyReadable } from "../../infrastructure/security/file_security_check.ts";
import { launchDetachedHost } from "../detached_host_process.ts";
import {
  type DetachedStartOutcome,
  readLogTail,
  startDetachedHost,
} from "./detached_host_launcher.ts";
import { detachedHostEnv } from "./detached_host_env.ts";
import { readHostLaunchEnv } from "./host_launch_env_file.ts";
import { hostLaunchEnvFile, hostLayout, hostLogFile } from "./host_layout.ts";
import { readHostStatusRecord } from "./host_status.ts";
import {
  HOST_RESTART_STOP_TIMEOUT_MS,
  type HostStopOutcome,
  stopHostAndWait,
} from "./host_stop.ts";

export interface DetachedHostRestartDeps {
  readonly os: typeof Deno.build.os;
  /** the folders the record was found under, which the new host is pinned to */
  readonly swampHome: string;
  readonly configDir: string;
  readonly launchEnvPath: string;
  /** the version the update installed */
  readonly version: string;
  /** a host started inside the autoupdate's systemd unit is killed when the unit ends */
  readonly insideUpdateUnit: () => Promise<boolean>;
  readonly readHostRecord: () => Promise<HostRecordView>;
  readonly readLaunchEnv: () => Promise<AttachedEnvRead>;
  /** whether the swamp captured before the update's swap is still there to start */
  readonly execPathPresent: () => Promise<boolean>;
  readonly stopHost: (
    reason: HostStopReason,
    expectPid: number,
  ) => Promise<HostStopOutcome>;
  readonly startHost: (
    env: Record<string, string>,
  ) => Promise<DetachedStartOutcome>;
}

/** the preconditions are checked before the stop, so a refusal leaves the host running */
export async function restartDetachedHost(
  deps: DetachedHostRestartDeps,
): Promise<DaemonRestartOutcome> {
  const record = await deps.readHostRecord();
  // a host draining for someone's stop stays stopped
  if (
    record.kind !== "found" || record.liveness !== "live" ||
    record.record.startedBy !== "detached" ||
    record.record.state !== "listening" ||
    !isNewerCalVer(deps.version, record.record.version)
  ) {
    return "not_running";
  }
  const { pid } = record.record;
  if (await deps.insideUpdateUnit()) {
    throw new Error(
      `The serve host (pid ${pid}) started in the background was left running, since this update runs in a systemd unit that stops every process it starts when it ends. The next swamp serve --via-host restarts it if it serves no other workspace; otherwise restart it with swamp serve host stop, then swamp serve --via-host.`,
    );
  }
  const kept = await deps.readLaunchEnv();
  // a host started before hosts kept one is not a failure of this update
  if (kept.kind === "none") return "not_running";
  if (kept.kind !== "found") {
    throw markErrorPaths(
      new Error(
        `The serve host (pid ${pid}) started in the background was left running, since its launch environment ${kept.path} is refused: ${kept.reason}. Restart it with swamp serve host stop, then swamp serve --via-host.`,
      ),
      [kept.path],
    );
  }
  if (!await deps.execPathPresent()) {
    throw new Error(
      `The serve host (pid ${pid}) started in the background was left running, since the updated swamp binary cannot be found. Restart it with swamp serve host stop, then swamp serve --via-host.`,
    );
  }
  // the allowlist again, so a file changed since the host wrote it adds nothing to the new host
  const env = detachedHostEnv(kept.env, {
    os: deps.os,
    cwd: deps.swampHome,
    swampHome: deps.swampHome,
    configDir: deps.configDir,
  });
  const stopped = await deps.stopHost("restart", pid);
  switch (stopped.kind) {
    case "stopped":
      // someone stopped the host meanwhile, and a stop is not undone
      if (stopped.stopReason === "stop") return "not_running";
      break;
    case "exited":
    case "not-running":
      break;
    case "daemon-run":
    case "changed":
      return "not_running";
    case "still-draining":
      throw new Error(
        `The serve host (pid ${pid}) was asked to restart after the update and is still draining; it stops, and the next swamp serve --via-host starts a host with the new version.`,
      );
    case "unreadable":
      throw new Error(
        `The serve host record cannot be read, so the host (pid ${pid}) was not restarted: ${stopped.reason}`,
      );
    case "request-failed":
      throw new Error(
        `The serve host (pid ${pid}) could not be asked to restart: ${stopped.reason}`,
      );
  }
  const started = await deps.startHost(env);
  switch (started.kind) {
    case "listening":
      return "restarted";
    case "refuse":
      throw new Error(
        `The serve host was stopped for the update, and a new one was refused (${started.why}); the next swamp serve --via-host starts one.`,
      );
    case "unstarted":
      throw new Error(
        `The serve host was stopped for the update, and a new one could not be started: ${started.reason}; the next swamp serve --via-host starts one.`,
      );
    case "fail":
      throw new Error(
        `The serve host was stopped for the update, and the new one ${
          started.why === "exited"
            ? "exited before it listened"
            : "did not listen in time"
        }; the next swamp serve --via-host starts one.${
          started.logTail.length === 0
            ? ""
            : ` The end of its log:\n${started.logTail.join("\n")}`
        }`,
      );
  }
}

/** the real effects, over this process's swamp folders; execPath is the binary the update installed */
export function realDetachedHostRestart(
  execPath: string,
  version: string,
): () => Promise<DaemonRestartOutcome> {
  return () => {
    const swampHome = resolve(getSwampDataDir());
    const configDir = resolve(getSwampConfigDir());
    const { stateDir } = hostLayout({ configDir, dataDir: swampHome });
    const readHostRecord = () =>
      readHostStatusRecord(stateDir, probeHostProcess);
    const sleep = (ms: number) =>
      new Promise<void>((done) => setTimeout(done, ms));
    const hostLogPath = hostLogFile(stateDir);
    return restartDetachedHost({
      os: Deno.build.os,
      version,
      insideUpdateUnit: async () => {
        if (Deno.build.os !== "linux") return false;
        try {
          return inAutoupdateUnit(await Deno.readTextFile("/proc/self/cgroup"));
        } catch {
          return false;
        }
      },
      swampHome,
      configDir,
      launchEnvPath: hostLaunchEnvFile(stateDir),
      readHostRecord,
      readLaunchEnv: () =>
        readHostLaunchEnv(stateDir, {
          checkPrivate: checkFileNotBroadlyReadable,
        }),
      execPathPresent: async () => {
        try {
          return (await Deno.stat(execPath)).isFile;
        } catch {
          return false;
        }
      },
      stopHost: (reason, expectPid) =>
        stopHostAndWait(reason, HOST_RESTART_STOP_TIMEOUT_MS, {
          readRecord: readHostRecord,
          requestStop: (why) => writeHostStopRequest(stateDir, why),
          sleep,
          now: () => Date.now(),
        }, expectPid),
      startHost: (env) =>
        startDetachedHost({
          version: VERSION,
          readHostRecord,
          probeHostLock: () => hostStateLockHeld(stateDir),
          launch: () => launchDetachedHost({ env, cwd: swampHome, execPath }),
          readLogTail: () => readLogTail(hostLogPath),
          sleep,
          now: () => new Date(),
          signal: new AbortController().signal,
        }),
    });
  };
}
