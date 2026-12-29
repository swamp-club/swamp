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

/** the timer a timer-started run fired for */
export const TIMER_TAG = "swamp.lifecycle.timer";

/** when that timer was due, as a scheduled run carries swamp.trigger.scheduledFor */
export const TIMER_DUE_TAG = "swamp.lifecycle.timer.dueAt";

export const TIMER_SKIP_REASONS = [
  "stale",
  "wrong_state",
  "transition_pending",
  "claimed",
  "too_late",
  "paused",
  "remote_unsupported",
  "requires_not_met",
] as const;

export type TimerSkipReason = typeof TIMER_SKIP_REASONS[number];

export function timerRunTags(
  timer: string,
  dueAt: Date,
): Record<string, string> {
  return { [TIMER_TAG]: timer, [TIMER_DUE_TAG]: dueAt.toISOString() };
}
