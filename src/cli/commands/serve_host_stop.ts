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

import { Command } from "@cliffy/command";
import { markErrorPaths, UserError } from "../../domain/errors.ts";
import type { HostProcessProbe } from "../../domain/serve/host_record.ts";
import { createContext, type GlobalOptions } from "../context.ts";
import {
  hostRecordPath,
  probeHostProcess,
} from "../../infrastructure/persistence/host_record_file.ts";
import {
  hostStopRequestPath,
  writeHostStopRequest,
} from "../../infrastructure/persistence/host_stop_request_file.ts";
import {
  DAEMON_DISABLE_COMMAND,
  type HostStopData,
  renderHostStop,
} from "../../presentation/output/serve_host_output.ts";
import {
  type HostStatusRecord,
  readHostStatusRecord,
} from "../../serve/host/host_status.ts";
import { hostStateDir } from "./serve_host_status.ts";

// deno-lint-ignore no-explicit-any
type AnyOptions = any;

export const DEFAULT_STOP_TIMEOUT_SECONDS = 120;
const POLL_MS = 250;

export interface HostStopDeps {
  readonly readRecord: () => Promise<HostStatusRecord>;
  readonly requestStop: () => Promise<void>;
  readonly sleep: (ms: number) => Promise<void>;
  readonly now: () => number;
}

export function defaultHostStopDeps(
  stateDir: string,
  probe: (pid: number) => HostProcessProbe = probeHostProcess,
): HostStopDeps {
  return {
    readRecord: () => readHostStatusRecord(stateDir, probe),
    requestStop: () => writeHostStopRequest(stateDir, "stop"),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    now: () => Date.now(),
  };
}

function notRunning(
  host: "none" | "stopped" | "stale",
  stateDir: string,
): HostStopData {
  return {
    outcome: "not-running",
    host,
    stateDir,
    hostWithoutRecordPossible: true,
  };
}

/** a Ctrl-C during the wait leaves the request in place, and the host still stops */
export async function runServeHostStop(
  stateDir: string,
  timeoutSeconds: number,
  deps: HostStopDeps,
): Promise<HostStopData> {
  const first = await deps.readRecord();
  if (first.kind === "unreadable") {
    const path = hostRecordPath(stateDir);
    throw markErrorPaths(
      new UserError(
        `The host record ${path} cannot be read, so swamp cannot tell whether a host runs: ${first.reason}`,
      ),
      [path],
    );
  }
  if (first.kind === "absent") {
    return notRunning("none", stateDir);
  }
  if (first.liveness !== "live") return notRunning(first.liveness, stateDir);
  const { pid, startedBy } = first.record;
  if (startedBy === "daemon") {
    throw new UserError(
      `The host (pid ${pid}) is run by the swamp serve host daemon, which would start it again. Stop it with ${DAEMON_DISABLE_COMMAND}.`,
    );
  }
  try {
    await deps.requestStop();
  } catch (error) {
    const path = hostStopRequestPath(stateDir);
    const reason = error instanceof Error ? error.message : String(error);
    throw markErrorPaths(
      new UserError(
        `The stop request ${path} cannot be written, so the host (pid ${pid}) was not asked to stop: ${reason}`,
      ),
      [path],
    );
  }
  const deadline = deps.now() + timeoutSeconds * 1000;
  while (true) {
    const read = await deps.readRecord();
    if (read.kind === "found" && read.record.pid === pid) {
      if (read.liveness === "stopped") {
        return {
          outcome: "stopped",
          pid,
          stopReason: read.record.stopReason ?? "stop",
          stateDir,
        };
      }
      if (read.liveness === "stale") {
        return { outcome: "exited", pid, stateDir };
      }
    } else if (read.kind === "found" || read.kind === "absent") {
      // another host's record, or none: this one is gone
      return { outcome: "exited", pid, stateDir };
    }
    if (deps.now() >= deadline) {
      throw new UserError(
        `The host (pid ${pid}) is still draining after ${timeoutSeconds} s. It keeps stopping; wait with swamp serve host status, or raise --timeout.`,
      );
    }
    await deps.sleep(POLL_MS);
  }
}

export const serveHostStopCommand = new Command()
  .name("stop")
  .description(
    "Stop the swamp serve host running on this machine's state folder and wait while it drains every workspace",
  )
  .option(
    "--timeout <seconds:integer>",
    `How long to wait for the drain before exiting non-zero [default: ${DEFAULT_STOP_TIMEOUT_SECONDS}]`,
  )
  .example("Stop the host", "swamp serve host stop")
  .example(
    "Stop the host, waiting up to five minutes",
    "swamp serve host stop --timeout 300",
  )
  .action(async function (options: AnyOptions) {
    const ctx = createContext(options as GlobalOptions, [
      "serve",
      "host",
      "stop",
    ]);
    const timeout = (options.timeout as number | undefined) ??
      DEFAULT_STOP_TIMEOUT_SECONDS;
    if (timeout < 0) {
      throw new UserError("--timeout takes a number of seconds, 0 or more.");
    }
    const stateDir = hostStateDir();
    renderHostStop(
      await runServeHostStop(stateDir, timeout, defaultHostStopDeps(stateDir)),
      ctx.outputMode,
    );
  });
