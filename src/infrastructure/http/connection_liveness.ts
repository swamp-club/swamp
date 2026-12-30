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

/** quiet for this long, a connection is asked for a sign of life */
export const PING_AFTER_MS = 15_000;
export const ANSWER_WITHIN_MS = 30_000;

/** a timer this late ran on a machine that slept or a page that was frozen */
const LATE_TIMER_MS = 5_000;

export interface LivenessTimers {
  setTimer(fn: () => void, ms: number): number;
  clearTimer(id: number): void;
}

export interface ConnectionLivenessOptions {
  /** any frame that comes back answers it, an error included */
  ping(): void;
  /** called at most once, and never after stop */
  onSilent(): void;
  onAnswered?(): void;
  pingAfterMs?: number;
  answerWithinMs?: number;
  timers?: LivenessTimers;
  now?: () => number;
}

export interface ConnectionLiveness {
  received(): void;
  stop(): void;
}

const globalTimers: LivenessTimers = {
  setTimer: (fn, ms) => Number(globalThis.setTimeout(fn, ms)),
  clearTimer: (id) => globalThis.clearTimeout(id),
};

/**
 * a path can die without closing the socket, and a WebSocket's own pings are
 * hidden from script, so an open connection is judged by the frames it brings
 */
export function watchConnection(
  options: ConnectionLivenessOptions,
): ConnectionLiveness {
  const pingAfterMs = options.pingAfterMs ?? PING_AFTER_MS;
  const answerWithinMs = options.answerWithinMs ?? ANSWER_WITHIN_MS;
  const timers = options.timers ?? globalTimers;
  const now = options.now ?? Date.now;
  let lastFrameAt = now();
  let awaitingAnswer = false;
  let dueAt = 0;
  let timer: number | undefined;
  let stopped = false;

  const arm = (ms: number) => {
    dueAt = now() + ms;
    timer = timers.setTimer(check, ms);
  };
  const ping = () => {
    awaitingAnswer = true;
    arm(answerWithinMs);
    try {
      options.ping();
    } catch {
      // the missing answer decides
    }
  };
  const check = () => {
    if (stopped) return;
    if (awaitingAnswer) {
      // an answer may be waiting behind this timer, so ask once more
      if (now() - dueAt > LATE_TIMER_MS) return ping();
      stopped = true;
      options.onSilent();
      return;
    }
    // negative once the clock was set back: how long it was quiet is unknown
    const quietMs = now() - lastFrameAt;
    if (quietMs >= 0 && quietMs < pingAfterMs) arm(pingAfterMs - quietMs);
    else ping();
  };

  arm(pingAfterMs);
  return {
    received() {
      lastFrameAt = now();
      if (stopped || !awaitingAnswer) return;
      awaitingAnswer = false;
      if (timer !== undefined) timers.clearTimer(timer);
      arm(pingAfterMs);
      options.onAnswered?.();
    },
    stop() {
      stopped = true;
      if (timer !== undefined) timers.clearTimer(timer);
    },
  };
}
