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

import { UserError } from "../errors.ts";
import type { ActiveRun, ActiveRunStatus } from "./active_run.ts";

export const RUN_TRACKED_ELSEWHERE_CODE = "run_already_in_progress";

/** a launch that may still be running has this id */
export class RunTrackedElsewhereError extends UserError {
  constructor(runId: string, pid: number) {
    super(
      `Run ${runId} was not started: process ${pid} is already running it.`,
      RUN_TRACKED_ELSEWHERE_CODE,
    );
    this.name = "RunTrackedElsewhereError";
  }
}

export interface RunTrackerRepository {
  /** throws RunTrackedElsewhereError while a launch under this id may be live */
  register(run: ActiveRun): void;

  markAutoContinued?(runId: string, interruptReason: string): void;

  heartbeat(runId: string): void;

  complete(runId: string, status: ActiveRunStatus, reason?: string): void;

  /**
   * gives a suspended or interrupted row the status its run record ended with,
   * for a run ended by something other than its owner. complete ignores an
   * interrupted row, so a run serve's shutdown aborted stays interrupted. Takes
   * effect once the record's change commits, never when it is dropped.
   */
  closeWithRecord(
    runId: string,
    status: ActiveRunStatus,
    reason?: string,
  ): void;

  /** puts a cancelled or failed row back for a run whose record is suspended */
  reopenSuspended(runId: string): void;

  /**
   * marks an interrupted row's run record settled so retention may purge it;
   * until then the row is the only evidence the owner died, which recover and
   * doctor need. No-op unless interrupted and unsettled.
   */
  markSettled(runId: string, reason: string): void;

  /**
   * puts a row its owner completed back to running when the final run record
   * was not committed, so dead-owner settling finds the run. Only rows owned by
   * pid on hostname; returns whether one was put back.
   */
  reopenCompleted(runId: string, pid: number, hostname: string): boolean;

  /**
   * records reason on a row its owner completed as cancelled without one, as
   * when the owner saves its outcome before the cancel command completes the
   * row; other rows are left alone
   */
  recordCancelReason(runId: string, reason: string): void;

  /**
   * moves a row its owner completed as cancelled to interrupted with reason,
   * for a run whose record shutdown interrupted after the run settled
   */
  interruptCancelled(runId: string, reason: string): void;

  /**
   * hands a row that is not running or completed to the resuming process as
   * running with a fresh heartbeat. The record decides whether a run may resume,
   * so a row that says cancelled is only out of date. False if the row is gone.
   */
  reactivate(
    runId: string,
    pid: number,
    hostname: string,
    instanceId?: string,
  ): boolean;

  findById(runId: string): ActiveRun | null;

  findAllRunning(): ActiveRun[];

  findStaleRuns(ttlMs: number): ActiveRun[];

  /** running, or interrupted with no reason: its record may still say running */
  findUnsettled(): ActiveRun[];

  /**
   * interrupts every row or none: false when one has beaten, ended or changed
   * hands since the caller read it
   */
  interruptUnmoved(rows: readonly ActiveRun[]): boolean;

  findAll(): ActiveRun[];

  findRecent(hours?: number): ActiveRun[];

  /** keep names stale rows the caller settles itself */
  reapStaleRuns(
    ttlMs: number,
    instanceId?: string,
    keep?: (run: ActiveRun) => boolean,
  ): ActiveRun[];

  close(): void;
}
