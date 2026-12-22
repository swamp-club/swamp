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

const EMPTY = "[empty]";
const FRAMES = ["|", "/", "-", "\\"];
const TURNS_AFTER_INPUT = 4;

const received = (frame: number) => `[input received ${FRAMES[frame]}]`;

export const INDICATOR_WIDTH = received(0).length;

/** Told only whether the line is empty, so what it shows cannot give away the length. */
export class SecretInputIndicator {
  #empty = true;
  #frame = 0;
  #turnsLeft = 0;
  #drawnLength = 0;

  get text(): string {
    return this.#empty ? EMPTY : received(this.#frame);
  }

  /** Replaces what the last draw left, with the cursor right after the text. */
  draw(): string {
    const text = this.text;
    const drawn = "\b".repeat(this.#drawnLength) +
      text.padEnd(INDICATOR_WIDTH) +
      "\b".repeat(INDICATOR_WIDTH - text.length);
    this.#drawnLength = text.length;
    return drawn;
  }

  /** Returns whether the text changed. */
  edited(empty: boolean): boolean {
    const changed = empty !== this.#empty;
    this.#empty = empty;
    this.#turnsLeft = TURNS_AFTER_INPUT;
    return changed;
  }

  /** Returns whether the text changed. */
  tick(): boolean {
    if (this.#empty || this.#turnsLeft === 0) return false;
    this.#turnsLeft--;
    this.#frame = (this.#frame + 1) % FRAMES.length;
    return true;
  }
}

/** Backspaces cannot cross a wrapped row, so an indicator that would wrap starts its own line. */
export function indicatorSeparator(prompt: string, columns: number): string {
  return prompt.length + INDICATOR_WIDTH < columns ? "" : "\n";
}
