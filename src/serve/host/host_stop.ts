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

import type {
  HostRecordLiveness,
  HostStopReason,
} from "../../domain/serve/host_record.ts";
import type { HostStatusRecord } from "./host_status.ts";

export const HOST_STOP_POLL_MS = 250;
/** as long as swamp serve host stop waits by default */
export const HOST_RESTART_STOP_TIMEOUT_MS = 120_000;

export interface HostStopDeps {
  readonly readRecord: () => Promise<HostStatusRecord>;
  readonly requestStop: (reason: HostStopReason) => Promise<void>;
  readonly sleep: (ms: number) => Promise<void>;
  readonly now: () => number;
}

export type HostStopOutcome =
  | {
    readonly kind: "not-running";
    readonly host: Exclude<HostRecordLiveness, "live"> | "none";
  }
  | { readonly kind: "unreadable"; readonly reason: string }
  | { readonly kind: "daemon-run"; readonly pid: number }
  /** a host other than the one the caller judged is live, so nothing was asked */
  | { readonly kind: "changed"; readonly pid: number }
  | {
    readonly kind: "request-failed";
    readonly pid: number;
    readonly reason: string;
  }
  | {
    readonly kind: "stopped";
    readonly pid: number;
    readonly stopReason: HostStopReason;
  }
  | { readonly kind: "exited"; readonly pid: number }
  | { readonly kind: "still-draining"; readonly pid: number };

/** asks the live host to stop and waits for its drain; a host already stopping for a restart is waited on, not asked again */
export async function stopHostAndWait(
  reason: HostStopReason,
  timeoutMs: number,
  deps: HostStopDeps,
  expectPid?: number,
): Promise<HostStopOutcome> {
  const first = await deps.readRecord();
  if (first.kind === "unreadable") {
    return { kind: "unreadable", reason: first.reason };
  }
  if (first.kind === "absent") return { kind: "not-running", host: "none" };
  if (first.liveness !== "live") {
    return { kind: "not-running", host: first.liveness };
  }
  const { pid, startedBy } = first.record;
  if (startedBy === "daemon") return { kind: "daemon-run", pid };
  if (expectPid !== undefined && pid !== expectPid) {
    return { kind: "changed", pid };
  }
  // the draining host reads requests again only as it ends, where a second restart adds nothing
  const restarting = first.record.state === "stopping" &&
    first.record.stopReason === "restart";
  if (!(reason === "restart" && restarting)) {
    try {
      await deps.requestStop(reason);
    } catch (error) {
      return {
        kind: "request-failed",
        pid,
        reason: error instanceof Error ? error.message : String(error),
      };
    }
  }
  const deadline = deps.now() + timeoutMs;
  while (true) {
    const read = await deps.readRecord();
    if (read.kind === "found" && read.record.pid === pid) {
      if (read.liveness === "stopped") {
        return {
          kind: "stopped",
          pid,
          stopReason: read.record.stopReason ?? "stop",
        };
      }
      if (read.liveness === "stale") return { kind: "exited", pid };
    } else if (read.kind === "found" || read.kind === "absent") {
      // another host's record, or none: this one is gone
      return { kind: "exited", pid };
    }
    if (deps.now() >= deadline) return { kind: "still-draining", pid };
    await deps.sleep(HOST_STOP_POLL_MS);
  }
}
