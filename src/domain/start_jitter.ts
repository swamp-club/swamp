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

import { z } from "zod";

// keeps every jitter sleep far below the timer ceiling (about 24.8 days)
export const MAX_JITTER_SECONDS = 3600;

export const JitterSecondsSchema = z.number().int().positive().max(
  MAX_JITTER_SECONDS,
  { message: `jitter is at most ${MAX_JITTER_SECONDS} seconds` },
);

/** a uniform offset in [0, maxMs); random() follows Math.random's range */
export function jitterOffsetMs(maxMs: number, random: () => number): number {
  if (!(maxMs > 0)) return 0;
  const draw = Math.floor(random() * maxMs);
  return Math.min(Math.max(draw, 0), Math.ceil(maxMs) - 1);
}

export interface JitterTimer {
  now(): number;
  setTimer(fn: () => void, ms: number): () => void;
}

export const systemJitterTimer: JitterTimer = {
  now: () => Date.now(),
  setTimer: (fn, ms) => {
    const handle = setTimeout(fn, ms);
    return () => clearTimeout(handle);
  },
};

/** resolves at deadline, or at once when any signal aborts; never rejects */
export function sleepUntil(
  deadline: number,
  signals: readonly (AbortSignal | undefined)[],
  timer: JitterTimer = systemJitterTimer,
): Promise<void> {
  const live = signals.filter((signal) => signal !== undefined);
  const ms = deadline - timer.now();
  if (ms <= 0 || live.some((signal) => signal.aborted)) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => {
    const finish = () => {
      cancel();
      for (const signal of live) signal.removeEventListener("abort", finish);
      resolve();
    };
    const cancel = timer.setTimer(finish, ms);
    for (const signal of live) {
      signal.addEventListener("abort", finish, { once: true });
    }
  });
}
