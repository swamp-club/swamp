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
  DAEMON_DISABLE_HINT,
  type HostStopData,
  renderHostStop,
} from "../../presentation/output/serve_host_output.ts";
import {
  type HostStatusRecord,
  readHostStatusRecord,
} from "../../serve/host/host_status.ts";
import {
  HOST_STOP_POLL_MS,
  stopHostAndWait,
} from "../../serve/host/host_stop.ts";
import { hostStateLockHeld } from "../../infrastructure/persistence/host_state_lock.ts";
import { hostStateDir } from "./serve_host_status.ts";

// deno-lint-ignore no-explicit-any
type AnyOptions = any;

export const DEFAULT_STOP_TIMEOUT_SECONDS = 120;
/** a host that starts or ends holds its lock for a moment without a live record */
const NO_RECORD_WAIT_MS = 2_000;

export interface HostStopDeps {
  readonly readRecord: () => Promise<HostStatusRecord>;
  readonly requestStop: () => Promise<void>;
  readonly hostLockHeld: () => Promise<boolean>;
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
    hostLockHeld: () => hostStateLockHeld(stateDir),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    now: () => Date.now(),
  };
}

async function lockHeld(
  stateDir: string,
  deps: HostStopDeps,
): Promise<boolean> {
  try {
    return await deps.hostLockHeld();
  } catch (error) {
    throw markErrorPaths(
      new UserError(
        `The host lock in ${stateDir} cannot be checked, so swamp cannot tell whether a host runs: ${
          error instanceof Error ? error.message : String(error)
        }`,
      ),
      [stateDir],
    );
  }
}

/** a Ctrl-C during the wait leaves the request in place, and the host still stops */
export async function runServeHostStop(
  stateDir: string,
  timeoutSeconds: number,
  deps: HostStopDeps,
): Promise<HostStopData> {
  const stop = () =>
    stopHostAndWait("stop", timeoutSeconds * 1000, {
      ...deps,
      requestStop: () => deps.requestStop(),
    });
  let outcome = await stop();
  const giveUpAt = deps.now() + NO_RECORD_WAIT_MS;
  // only once no record is live, since the check itself holds the lock for an instant
  while (outcome.kind === "not-running" && await lockHeld(stateDir, deps)) {
    if (deps.now() >= giveUpAt) {
      throw markErrorPaths(
        new UserError(
          `A host holds ${stateDir} but keeps no record, so it runs an older swamp or could not write one, and it cannot be asked to stop. Stop it with Ctrl-C in its own terminal or with SIGTERM. If a service runs it, use ${DAEMON_DISABLE_HINT}.`,
        ),
        [stateDir],
      );
    }
    await deps.sleep(HOST_STOP_POLL_MS);
    outcome = await stop();
  }
  switch (outcome.kind) {
    case "unreadable": {
      const path = hostRecordPath(stateDir);
      throw markErrorPaths(
        new UserError(
          `The host record ${path} cannot be read, so swamp cannot tell whether a host runs: ${outcome.reason}`,
        ),
        [path],
      );
    }
    case "not-running":
      return { outcome: "not-running", host: outcome.host, stateDir };
    case "daemon-run":
      throw new UserError(
        `The host (pid ${outcome.pid}) is run by the swamp serve host daemon, which would start it again. Stop it with ${DAEMON_DISABLE_HINT}.`,
      );
    case "changed":
      throw new Error(
        "a stop that expects no pid is never told the host changed",
      );
    case "request-failed": {
      const path = hostStopRequestPath(stateDir);
      throw markErrorPaths(
        new UserError(
          `The stop request ${path} cannot be written, so the host (pid ${outcome.pid}) was not asked to stop: ${outcome.reason}`,
        ),
        [path],
      );
    }
    case "stopped":
      return {
        outcome: "stopped",
        pid: outcome.pid,
        stopReason: outcome.stopReason,
        stateDir,
      };
    case "exited":
      return { outcome: "exited", pid: outcome.pid, stateDir };
    case "still-draining":
      throw new UserError(
        `The host (pid ${outcome.pid}) is still draining after ${timeoutSeconds} s. It keeps stopping; wait with swamp serve host status, or raise --timeout.`,
      );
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
