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
  type ActiveRun,
  type ProcessHost,
  STALE_TTL_MS,
} from "./active_run.ts";

export interface TrackedOwnerRow {
  readonly pid: number;
  readonly ownerStartTime: string | null;
  readonly instanceId: string | undefined;
}

export interface OwnerProbe {
  readonly present: boolean;
  readonly zombie: boolean;
  readonly startTime?: string;
}

export interface JudgingProcess {
  readonly pid: number;
  readonly startTime?: string;
  readonly instanceId?: string;
  readonly probe: (pid: number) => OwnerProbe;
}

/**
 * a pid is judged only by a caller that already placed the row on this
 * process host; an unreadable start time proves nothing, so presence decides
 */
export function trackedOwnerGone(
  row: TrackedOwnerRow,
  self: JudgingProcess,
): boolean {
  if (row.pid === self.pid) {
    if (row.ownerStartTime !== null && self.startTime !== undefined) {
      return row.ownerStartTime !== self.startTime;
    }
    // without a start time, only a serve row under another instance id shows
    // a predecessor that held this pid
    return row.ownerStartTime === null && row.instanceId !== undefined &&
      self.instanceId !== undefined && row.instanceId !== self.instanceId;
  }
  const probe = self.probe(row.pid);
  if (!probe.present || probe.zombie) return true;
  return row.ownerStartTime !== null && probe.startTime !== undefined &&
    row.ownerStartTime !== probe.startTime;
}

/** never 0, since a cancel tells its caller to wait this long */
export function secondsUntilOwnerExpires(
  row: ActiveRun,
  now: number = Date.now(),
): number {
  const left = row.heartbeatAt.getTime() + STALE_TTL_MS - now;
  return Math.max(1, Math.ceil(left / 1000));
}

export type OwnerVerdict = "gone" | "live" | "unjudged";

export interface OwnerJudge extends ProcessHost {
  readonly instanceId?: string;
  /** asked only about a row whose pid can be looked up here */
  ownerGone(row: TrackedOwnerRow): boolean;
}

/**
 * a pid from another pid namespace names nothing here, so that owner is judged
 * by its last heartbeat; a row from another host is left to that host
 */
export function judgeTrackedOwner(
  row: ActiveRun,
  judge: OwnerJudge,
  now: number = Date.now(),
): OwnerVerdict {
  if (row.isOtherInstanceThan(judge.instanceId)) return "unjudged";
  const ownInstance = judge.instanceId !== undefined &&
    row.instanceId === judge.instanceId;
  switch (ownInstance ? "here" : row.placementFrom(judge)) {
    case "here":
      return judge.ownerGone(row) ? "gone" : "live";
    case "other_namespace":
      return row.heartbeatExpired(STALE_TTL_MS, now) ? "gone" : "live";
    case "other_host":
      return "unjudged";
  }
}

/**
 * only for a cancel someone asked for: judgeTrackedOwner leaves another host's
 * run to that host, but a cancel must refuse it or settle it
 */
export function judgeOwnerForCancel(
  row: ActiveRun,
  here: ProcessHost,
  now: number = Date.now(),
): "here" | "live_elsewhere" | "gone_elsewhere" {
  if (row.placementFrom(here) === "here") return "here";
  return row.heartbeatExpired(STALE_TTL_MS, now)
    ? "gone_elsewhere"
    : "live_elsewhere";
}
