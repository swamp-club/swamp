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

/** how often a phase that keeps going reports, so a long rebuild is not silent */
export const REBUILD_PROGRESS_INTERVAL_MS = 10_000;

export type RebuildProgressLine = (line: string) => void;

/**
 * reports a full rebuild's phases: each new phase at once, and within one at
 * most every interval
 */
export class RebuildProgress {
  readonly #emit: RebuildProgressLine;
  readonly #now: () => number;
  readonly #intervalMs: number;
  #phase: string | undefined;
  #last = 0;

  constructor(
    emit: RebuildProgressLine,
    now: () => number = () => performance.now(),
    intervalMs = REBUILD_PROGRESS_INTERVAL_MS,
  ) {
    this.#emit = emit;
    this.#now = now;
    this.#intervalMs = intervalMs;
  }

  report(phase: string, detail: string, fraction?: number): void {
    const now = this.#now();
    if (phase === this.#phase && now - this.#last < this.#intervalMs) return;
    this.#phase = phase;
    this.#last = now;
    const percent = fraction === undefined || !Number.isFinite(fraction)
      ? ""
      : ` (${Math.min(100, Math.floor(fraction * 100))}%)`;
    this.#emit(
      `Rebuilding the local read model: ${phase}, ${detail}${percent}`,
    );
  }
}
