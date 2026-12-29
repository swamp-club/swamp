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

/**
 * Windows supports only SIGINT (SIGTERM or SIGHUP listeners throw), so it
 * listens for other swamp processes' stop requests instead; POSIX registers all
 * three unless includePosixSignals is false
 */
import { listenForStopRequests } from "./windows_stop_request.ts";
import {
  DATA_WRITE_STOP_GRACE_MS,
  type InFlightDataWrites,
} from "../../domain/data/in_flight_data_writes.ts";
import { getSwampLogger } from "../logging/logger.ts";
import {
  currentProcessRuntime,
  processRuntimeSlot,
} from "../runtime/process_runtime.ts";

export interface ShutdownHandlerOptions {
  /**
   * Handler invoked once per signal arrival. Errors thrown synchronously
   * are not caught here; the caller is responsible for error handling
   * inside the handler.
   */
  handler: () => void | Promise<void>;
  /**
   * also registers SIGTERM and SIGHUP on POSIX; on Windows it decides whether
   * the handler listens for stop requests, the SIGTERM swamp sends there
   */
  includePosixSignals?: boolean;
  /**
   * leaves SIGHUP to the system, which ends the process: a closed terminal or
   * a lost SSH session only stops watching a run on serve, as a lost
   * connection does
   */
  leaveHangup?: boolean;
  /**
   * a second signal force-exits with code 130, preventing a stuck process when
   * in-flight work ignores the abort the handler fires
   */
  forceExitOnRepeat?: boolean;
  /**
   * with forceExitOnRepeat, a second signal first lets these started writes
   * land, up to DATA_WRITE_STOP_GRACE_MS; a third exits at once
   */
  dataWrites?: Pick<InFlightDataWrites, "size" | "settle">;
  /**
   * with forceExitOnRepeat, runs before the second signal's exit, after the
   * data-write wait; the caller bounds it
   */
  beforeForceExit?: () => Promise<void>;
  /**
   * the first signal also aborts commandStopSignal, which read-model catch-ups
   * follow; only a one-shot CLI command opts in, never serve or a worker
   */
  stopsCatchUps?: boolean;
}

const commandStop = processRuntimeSlot(() => ({
  controller: new AbortController(),
}));

/** aborted once, never reset in a process: a command that was told to stop stays stopped */
export function commandStopSignal(): AbortSignal {
  return commandStop().controller.signal;
}

export function resetCommandStopForTesting(): void {
  commandStop().controller = new AbortController();
}

export interface ShutdownHandlerHandle {
  dispose: () => void;
}

export interface ShutdownHandlerDeps {
  os?: typeof Deno.build.os;
  listenForStopRequests?: (handler: () => void) => (() => void) | undefined;
  exit?: (code: number) => void;
  addSignalListener?: typeof Deno.addSignalListener;
  removeSignalListener?: typeof Deno.removeSignalListener;
}

const POSIX_ONLY_SIGNALS: readonly Deno.Signal[] = ["SIGTERM", "SIGHUP"];

/**
 * a Windows stop request counts as a signal for forceExitOnRepeat; the disposer
 * removes only listeners actually registered and stops listening for stop
 * requests
 */
export function registerShutdownHandler(
  options: ShutdownHandlerOptions,
  {
    os = Deno.build.os,
    listenForStopRequests: listen = listenForStopRequests,
    exit = Deno.exit,
    addSignalListener = Deno.addSignalListener,
    removeSignalListener = Deno.removeSignalListener,
  }: ShutdownHandlerDeps = {},
): ShutdownHandlerHandle {
  const {
    handler,
    includePosixSignals = true,
    leaveHangup = false,
    forceExitOnRepeat = false,
    dataWrites,
    beforeForceExit,
    stopsCatchUps = false,
  } = options;

  const registered: Deno.Signal[] = [];

  let fired = 0;
  const signalled = forceExitOnRepeat
    ? () => {
      fired++;
      if (fired === 1) {
        handler();
        return;
      }
      const pendingWrites = dataWrites?.size ?? 0;
      if (fired > 2 || (pendingWrites === 0 && beforeForceExit === undefined)) {
        exit(130);
        return;
      }
      const finish = async () => {
        if (dataWrites !== undefined && pendingWrites > 0) {
          getSwampLogger(["shutdown"]).warn(
            "Waiting up to {seconds}s for {count} data write(s) to finish before exiting; press Ctrl+C again to exit now",
            {
              seconds: Math.ceil(DATA_WRITE_STOP_GRACE_MS / 1000),
              count: pendingWrites,
            },
          );
          await dataWrites.settle(DATA_WRITE_STOP_GRACE_MS);
        }
        await beforeForceExit?.();
      };
      finish().then(() => exit(130), () => exit(130));
    }
    : handler;
  // a signal listener runs in no async context: it acts for the runtime that registered it
  const runtime = currentProcessRuntime();
  const stop = commandStop(runtime);
  const inRuntime = stopsCatchUps
    ? () => {
      stop.controller.abort(
        new DOMException("The command was told to stop", "AbortError"),
      );
      return signalled();
    }
    : signalled;
  const wrappedHandler = () => runtime.run(inRuntime);

  addSignalListener("SIGINT", wrappedHandler);
  registered.push("SIGINT");

  let stopListening: (() => void) | undefined;
  if (includePosixSignals && os === "windows") {
    stopListening = listen(wrappedHandler);
  } else if (includePosixSignals) {
    for (const signal of POSIX_ONLY_SIGNALS) {
      if (leaveHangup && signal === "SIGHUP") continue;
      addSignalListener(signal, wrappedHandler);
      registered.push(signal);
    }
  }

  let disposed = false;

  function removeAll(): void {
    if (disposed) return;
    disposed = true;
    stopListening?.();
    for (const signal of registered) {
      try {
        removeSignalListener(signal, wrappedHandler);
      } catch {
        // Listener may have already been removed (e.g. if Deno's
        // signal infrastructure tore it down). Best-effort cleanup.
      }
    }
  }

  return { dispose: removeAll };
}
