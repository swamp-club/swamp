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

import type { HostStartedBy } from "../../domain/serve/host_record.ts";
import type {
  ServiceScheduler,
  ServiceStatus,
} from "../../domain/serve/service_scheduler.ts";
import { createHostServiceScheduler } from "../../infrastructure/daemon/service_scheduler_factory.ts";
import type { LaunchdMode } from "../../infrastructure/update/launchd_scheduler.ts";
import { startedByFromEnv } from "./host_record_writer.ts";

const QUERY_LIMIT_MS = 5_000;
const CHILD_PID_POLL_MS = 250;
/** a Windows supervisor records its child's pid just after it starts it */
const CHILD_PID_POLLS = 8;
const MODES: readonly LaunchdMode[] = ["agent", "daemon"];

export interface HostStartedByDeps {
  readonly env: (name: string) => string | undefined;
  readonly stdinIsTerminal: boolean;
  readonly os: typeof Deno.build.os;
  readonly pid: number;
  readonly ppid: number;
  readonly service: (
    mode: LaunchdMode,
  ) => Promise<Pick<ServiceScheduler, "status">>;
  readonly sleep: (ms: number) => Promise<void>;
  readonly limitMs?: number;
}

export function defaultHostStartedByDeps(
  env: (name: string) => string | undefined,
): HostStartedByDeps {
  return {
    env,
    stdinIsTerminal: Deno.stdin.isTerminal(),
    os: Deno.build.os,
    pid: Deno.pid,
    ppid: Deno.ppid,
    service: (mode) => createHostServiceScheduler({ mode }),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  };
}

/** a unit an older swamp installed sets no marker, so its service manager is asked whether it runs this process */
export async function resolveHostStartedBy(
  deps: HostStartedByDeps,
): Promise<HostStartedBy> {
  const marked = startedByFromEnv(deps.env);
  if (marked !== "foreground" || deps.stdinIsTerminal) return marked;
  const runBy = await Promise.all(
    MODES.map((mode) =>
      falseAfter(deps.limitMs ?? QUERY_LIMIT_MS, runsThisHost(mode, deps))
    ),
  );
  return runBy.includes(true) ? "daemon" : "foreground";
}

async function runsThisHost(
  mode: LaunchdMode,
  deps: HostStartedByDeps,
): Promise<boolean> {
  const windows = deps.os === "windows";
  const service = await deps.service(mode);
  for (let polls = 0;; polls++) {
    const status: ServiceStatus = await service.status();
    if (status.pid === deps.pid) return true;
    // a Windows service names its supervisor until the child's pid is recorded
    if (windows && status.pid === deps.ppid) return true;
    const unrecorded = windows && status.running && status.pid === undefined;
    if (!unrecorded || polls >= CHILD_PID_POLLS) return false;
    await deps.sleep(CHILD_PID_POLL_MS);
  }
}

/** a manager that cannot be asked, or does not answer in time, never holds up or fails a start */
async function falseAfter(
  ms: number,
  query: Promise<boolean>,
): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), ms);
  });
  try {
    return await Promise.race([query.catch(() => false), limit]);
  } finally {
    clearTimeout(timer);
  }
}
