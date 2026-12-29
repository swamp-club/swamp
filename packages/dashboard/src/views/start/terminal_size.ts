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

export interface TerminalSize {
  readonly cols: number;
  readonly rows: number;
}

/** the size in a server frame, or null when it is another kind of frame */
export function readSizeFrame(frame: unknown): TerminalSize | null {
  if (typeof frame !== "object" || frame === null) return null;
  const { type, cols, rows } = frame as Record<string, unknown>;
  if (type !== "size" || !isLength(cols) || !isLength(rows)) return null;
  return { cols, rows };
}

/**
 * Every page draws at the agent's size, so what the agent draws is never
 * wrapped or cut differently here. A page only asks for the size it fits; the
 * latest ask wins, and all open pages are told the result.
 */
export class TerminalSizer {
  readonly #fits: () => TerminalSize | undefined;
  readonly #ask: (size: TerminalSize) => void;
  readonly #draw: (size: TerminalSize) => void;
  #asked: TerminalSize | null = null;
  #told: TerminalSize | null = null;

  constructor(options: {
    /** the size that fits the page now; undefined when it cannot be measured */
    fits: () => TerminalSize | undefined;
    ask: (size: TerminalSize) => void;
    draw: (size: TerminalSize) => void;
  }) {
    this.#fits = options.fits;
    this.#ask = options.ask;
    this.#draw = options.draw;
  }

  /** asks even for the current size: the server may owe this page a redraw */
  connected(): void {
    this.#askUnless(null);
  }

  /** a box that still fits what it last asked for leaves another page's size */
  boxChanged(): void {
    this.#askUnless(this.#asked);
  }

  /** the user came to this page, so its size wins */
  focused(): void {
    this.#askUnless(this.#told);
  }

  told(size: TerminalSize): void {
    this.#told = size;
    this.#draw(size);
  }

  #askUnless(settled: TerminalSize | null): void {
    const fit = this.#fits();
    if (fit === undefined || !isLength(fit.cols) || !isLength(fit.rows)) return;
    if (fit.cols === settled?.cols && fit.rows === settled.rows) return;
    this.#asked = { cols: fit.cols, rows: fit.rows };
    this.#ask(this.#asked);
  }
}

function isLength(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 2;
}
