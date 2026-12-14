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

import { parseDataDuration } from "../data/duration.ts";
import type { LifecycleDefinition, LifecycleTimer } from "./lifecycle.ts";

/** a timer's identity within its lifecycle: load refuses two with one in and run */
export function timerName(timer: LifecycleTimer): string {
  return `${timer.in}:${timer.run}`;
}

export interface TimerAnchorRecord {
  state: string;
  version: number;
  transitionedAt: string;
}

export interface ArmedTimer {
  name: string;
  timer: LifecycleTimer;
  dueAt: Date;
}

/** earliest first; none when the record's time does not parse */
export function armedTimers<
  R extends Pick<TimerAnchorRecord, "state" | "transitionedAt">,
>(
  lifecycle: LifecycleDefinition,
  record: R | undefined,
): ArmedTimer[] {
  if (record === undefined || lifecycle.timers === undefined) return [];
  const since = new Date(record.transitionedAt).getTime();
  if (Number.isNaN(since)) return [];
  return lifecycle.timers
    .filter((timer) => timer.in === record.state)
    .map((timer) => ({
      name: timerName(timer),
      timer,
      dueAt: new Date(since + parseDataDuration(timer.after)),
    }))
    .sort((a, b) => a.dueAt.getTime() - b.dueAt.getTime());
}

export function isTooLate(armed: ArmedTimer, now: Date): boolean {
  if (armed.timer.maxLate === undefined) return false;
  return now.getTime() - armed.dueAt.getTime() >
    parseDataDuration(armed.timer.maxLate);
}
