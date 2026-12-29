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

import type { HostServiceConfig } from "../../domain/serve/service_config.ts";
import type { ServiceScheduler } from "../../domain/serve/service_scheduler.ts";
import type { LaunchdMode } from "../update/launchd_scheduler.ts";
import { markErrorPaths, UserError } from "../../domain/errors.ts";
import { detectBinaryOwnership } from "../update/scheduler_factory.ts";
import {
  HOST_JOB,
  type LaunchdServiceJob,
  LaunchdServiceScheduler,
  SERVE_JOB,
} from "./launchd_service_scheduler.ts";
import {
  HOST_UNIT,
  SERVE_UNIT,
  SystemdServiceScheduler,
  type SystemdServiceUnit,
} from "./systemd_service_scheduler.ts";
import { hasSystemctl } from "./has_systemctl.ts";
import {
  HOST_TASK,
  SERVE_TASK,
  type WindowsTaskJob,
  WindowsTaskServiceScheduler,
} from "./windows_task_service_scheduler.ts";
import {
  WindowsExclusiveScheduler,
  WindowsServiceScheduler,
} from "./windows_service_scheduler.ts";
import { isTrustedOwner, parseSddl } from "./windows_binary_trust.ts";
import { readOwnerAndDaclSddl } from "./windows_security.ts";
import { currentUserSid } from "./schtasks.ts";

/** the Windows counterpart of the Unix ownership rule: an administrator-owned install is system-wide */
export function windowsModeForOwner(
  ownerSid: string | undefined,
  userSid: string,
): LaunchdMode | "foreign" {
  if (isTrustedOwner(ownerSid)) return "daemon";
  return ownerSid === userSid ? "agent" : "foreign";
}

async function resolveWindowsServiceMode(): Promise<LaunchdMode> {
  let owner: string | undefined;
  try {
    owner = parseSddl(readOwnerAndDaclSddl(Deno.execPath())).owner;
  } catch {
    return "agent";
  }
  // whoami is spawned only for an owner that is not already trusted
  const result = isTrustedOwner(owner)
    ? "daemon"
    : windowsModeForOwner(owner, await currentUserSid());
  if (result === "foreign") {
    throw markErrorPaths(
      new UserError(
        `The swamp binary at ${Deno.execPath()} is owned by ${owner}, ` +
          `not your account, Administrators or SYSTEM.\n` +
          `Reinstall swamp for yourself (install.ps1 from a normal shell) or ` +
          `for all users (install.ps1 from an elevated shell), or pass --user.`,
      ),
      [Deno.execPath()],
    );
  }
  return result;
}

export async function resolveServiceMode(
  options?: { user?: boolean; os?: typeof Deno.build.os },
): Promise<LaunchdMode> {
  if (options?.user) {
    return "agent";
  }
  if ((options?.os ?? Deno.build.os) === "windows") {
    return await resolveWindowsServiceMode();
  }

  let currentUid: number | null = null;
  let binaryUid: number | null = null;
  try {
    currentUid = Deno.uid();
    const stat = await Deno.stat(Deno.execPath());
    binaryUid = stat.uid;
  } catch {
    return "agent";
  }

  const result = detectBinaryOwnership(binaryUid, currentUid);
  if (result === "foreign") {
    throw markErrorPaths(
      new UserError(
        `The swamp binary at ${Deno.execPath()} is owned by uid ${binaryUid}, ` +
          `not the current user or root.\n` +
          `Fix the installation so the binary is owned by your user or root:\n\n` +
          `  Option 1: sudo chown $(whoami) ${Deno.execPath()}\n` +
          `  Option 2: sudo chown root ${Deno.execPath()}`,
      ),
      [Deno.execPath()],
    );
  }
  return result;
}

export interface ServiceSchedulerOptions {
  mode?: LaunchdMode;
  os?: typeof Deno.build.os;
}

export function createServiceScheduler(
  options?: ServiceSchedulerOptions,
): Promise<ServiceScheduler> {
  return createScheduler(
    "swamp serve daemon",
    SERVE_JOB,
    SERVE_UNIT,
    SERVE_TASK,
    options,
  );
}

export function createHostServiceScheduler(
  options?: ServiceSchedulerOptions,
): Promise<ServiceScheduler<HostServiceConfig>> {
  return createScheduler(
    "swamp serve host daemon",
    HOST_JOB,
    HOST_UNIT,
    HOST_TASK,
    options,
  );
}

async function createScheduler<C>(
  command: string,
  job: LaunchdServiceJob<C>,
  unit: SystemdServiceUnit<C>,
  task: WindowsTaskJob<C>,
  options?: ServiceSchedulerOptions,
): Promise<ServiceScheduler<C>> {
  const mode = options?.mode ?? "agent";
  const os = options?.os ?? Deno.build.os;
  switch (os) {
    case "darwin":
      return new LaunchdServiceScheduler(mode, job);
    case "linux":
      if (await hasSystemctl()) {
        return new SystemdServiceScheduler(mode, unit);
      }
      throw new UserError(
        `${command} currently requires systemd on Linux, but systemctl was not found.\n` +
          "If you need support for your init system, please file a feature request:\n\n" +
          "  swamp issue feature",
      );
    case "windows":
      return windowsScheduler(command, task, mode);
    default:
      throw new UserError(
        `${command} is not yet supported on ${os}`,
      );
  }
}

function windowsScheduler<C>(
  command: string,
  task: WindowsTaskJob<C>,
  mode: LaunchdMode,
): ServiceScheduler<C> {
  const signInTask = new WindowsTaskServiceScheduler(task);
  const service = new WindowsServiceScheduler(task);
  return mode === "daemon"
    ? new WindowsExclusiveScheduler(command, service, {
      kind: "user",
      status: () => signInTask.status(),
      disableCommand: `${command} disable --user`,
    })
    : new WindowsExclusiveScheduler(command, signInTask, {
      kind: "system",
      status: () => service.status(),
      disableCommand:
        `${command} disable, run from an elevated shell with the swamp installed for all users`,
    });
}

/** on Windows, the other kind of the same daemon still installed after a disable, for the output to name */
export async function otherKindAfterDisable(
  scheduler: { status(): Promise<{ alsoInstalledAs?: "user" | "system" }> },
  command: string,
  os: typeof Deno.build.os = Deno.build.os,
): Promise<{ as: "user" | "system"; command: string } | undefined> {
  if (os !== "windows") return undefined;
  try {
    const { alsoInstalledAs } = await scheduler.status();
    return alsoInstalledAs === undefined
      ? undefined
      : { as: alsoInstalledAs, command };
  } catch {
    return undefined;
  }
}
