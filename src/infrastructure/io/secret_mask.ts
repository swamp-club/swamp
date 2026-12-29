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

const MASK = "*";
const ERASE = "\b \b";
const MIN_ROOM = 10;

/** Asterisks for hidden input, kept to one row because an erase cannot cross rows. */
export class SecretMask {
  /** Goes between the prompt and the mask; a line break when the row is nearly full. */
  readonly separator: string;
  readonly #room: number;
  #shown = 0;

  constructor(prompt: string, columns: number) {
    const left = columns - 1 - (prompt.length % columns);
    const fits = left >= MIN_ROOM;
    this.separator = fits ? "" : "\n";
    this.#room = fits ? left : columns - 1;
  }

  /** Returns what to write so the mask matches a line of `length` characters. */
  resize(length: number): string {
    const shown = Math.min(length, this.#room);
    const change = shown - this.#shown;
    this.#shown = shown;
    return change < 0 ? ERASE.repeat(-change) : MASK.repeat(change);
  }
}
