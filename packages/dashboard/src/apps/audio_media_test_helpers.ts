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

import type { Timers } from "../client/connection.ts";
import type {
  AudioCapture,
  AudioMedia,
  CaptureHandlers,
} from "./host_recorder.ts";

export interface FakeAudioMedia extends AudioMedia {
  /** How many times the microphone was asked for. */
  readonly opened: number;
  /** Captures still holding the microphone. */
  readonly live: number;
  readonly handlers: CaptureHandlers | null;
  readonly requested: { mimeType?: string; bitsPerSecond: number } | null;
  /** Settles the pending `capture`, when `manual` was set. */
  grant(): void;
}

export function fakeAudioMedia(options: {
  readonly unavailable?: string;
  readonly refuse?: boolean;
  readonly manual?: boolean;
  readonly bytes?: Uint8Array;
  readonly supported?: readonly string[];
} = {}): FakeAudioMedia {
  let opened = 0;
  let live = 0;
  let handlers: CaptureHandlers | null = null;
  let requested: FakeAudioMedia["requested"] = null;
  let pendingGrant: (() => void) | null = null;
  const bytes = options.bytes ?? new Uint8Array([1, 2, 3]);
  const capture = (): AudioCapture => {
    live++;
    let held = true;
    const release = () => {
      if (held) live--;
      held = false;
    };
    return {
      mimeType: "audio/webm;codecs=opus",
      finish: () => {
        release();
        return Promise.resolve(bytes.slice().buffer);
      },
      abort: release,
    };
  };
  return {
    get opened() {
      return opened;
    },
    get live() {
      return live;
    },
    get handlers() {
      return handlers;
    },
    get requested() {
      return requested;
    },
    unavailable: () => options.unavailable ?? null,
    supportsMimeType: (type) => (options.supported ?? []).includes(type),
    capture(request, given) {
      opened++;
      handlers = given;
      requested = request;
      if (options.refuse) {
        const error = new Error("Permission denied");
        error.name = "NotAllowedError";
        return Promise.reject(error);
      }
      if (!options.manual) return Promise.resolve(capture());
      return new Promise((resolve) => {
        pendingGrant = () => resolve(capture());
      });
    },
    grant() {
      pendingGrant?.();
    },
  };
}

export interface FakeTimers extends Timers {
  /** Runs every timer that is still set. */
  fire(): void;
  readonly pending: number;
}

export function fakeTimers(): FakeTimers {
  const set = new Map<number, () => void>();
  let next = 0;
  return {
    setTimer(fn) {
      set.set(++next, fn);
      return next;
    },
    clearTimer(id) {
      set.delete(id);
    },
    fire() {
      const due = [...set.values()];
      set.clear();
      for (const fn of due) fn();
    },
    get pending() {
      return set.size;
    },
  };
}
