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

const ETX = "\x03";
const LF = "\n";
const CR = "\r";
const BACKSPACE = "\x08";
const TAB = "\t";
const ESCAPE = "\x1b";
const DELETE = "\x7f";
const CTRL_U = "\x15";
const CTRL_W = "\x17";
const PASTE_START = "200";
const PASTE_END = "201";

export type SecretLineStatus =
  | "unchanged"
  | "edited"
  | "submitted"
  | "multiline"
  | "cancelled";

export class SecretLine {
  readonly #characters: string[] = [];
  #sequence: "none" | "escape" | "csi" | "ss3" = "none";
  #parameters = "";
  #pasting = false;
  #pastedBreak = false;

  get isEmpty(): boolean {
    return this.#characters.length === 0;
  }

  get length(): number {
    return this.#characters.length;
  }

  get value(): string {
    return this.#characters.join("");
  }

  /**
   * "multiline" means text followed a line break in one push or one bracketed
   * paste. Text after the character that ends the line is dropped.
   */
  push(text: string): SecretLineStatus {
    let edited = false;
    let end = 0;
    for (const character of text) {
      end += character.length;
      // Checked first, so an unfinished escape sequence cannot trap the user.
      if (character === ETX) return "cancelled";
      if (isLineBreak(character)) {
        if (!this.#pasting) {
          return [...text.slice(end)].every(isLineBreak)
            ? "submitted"
            : "multiline";
        }
        this.#pastedBreak = !this.isEmpty;
        continue;
      }
      if (this.#consumesAsSequence(character)) continue;
      if (character === DELETE || character === BACKSPACE) {
        edited = this.#characters.pop() !== undefined || edited;
      } else if (character === CTRL_U) {
        edited = this.#truncate(0) || edited;
      } else if (character === CTRL_W) {
        edited = this.#truncate(this.#lastWordStart()) || edited;
      } else if (!isIgnoredControl(character)) {
        if (this.#pastedBreak) return "multiline";
        this.#characters.push(character);
        edited = true;
      }
    }
    return edited ? "edited" : "unchanged";
  }

  #truncate(length: number): boolean {
    return this.#characters.splice(length).length > 0;
  }

  #lastWordStart(): number {
    let start = this.#characters.length;
    while (start > 0 && isBlank(this.#characters[start - 1])) start--;
    while (start > 0 && !isBlank(this.#characters[start - 1])) start--;
    return start;
  }

  #consumesAsSequence(character: string): boolean {
    const sequence = this.#sequence;
    if (character === ESCAPE) {
      this.#sequence = "escape";
      return true;
    }
    this.#sequence = "none";
    switch (sequence) {
      case "none":
        return false;
      case "ss3":
        return true;
      case "escape":
        if (character === "[") {
          this.#sequence = "csi";
          this.#parameters = "";
        } else if (character === "O") this.#sequence = "ss3";
        return this.#sequence !== "none";
      case "csi":
        if (character >= " " && character <= "?") {
          this.#sequence = "csi";
          this.#parameters += character;
        } else if (character === "~") {
          this.#trackPaste();
        }
        return character >= " " && character <= "~";
    }
  }

  #trackPaste(): void {
    if (this.#parameters !== PASTE_START && this.#parameters !== PASTE_END) {
      return;
    }
    this.#pasting = this.#parameters === PASTE_START;
    this.#pastedBreak = false;
  }
}

function isLineBreak(character: string): boolean {
  return character === CR || character === LF;
}

function isBlank(character: string): boolean {
  return character === " " || character === TAB;
}

function isIgnoredControl(character: string): boolean {
  if (character === TAB) return false;
  return character < " " || (character >= "\x7f" && character <= "\x9f");
}
