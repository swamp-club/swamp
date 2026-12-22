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

import { Utf8StreamDecoder } from "../../domain/utf8_stream_decoder.ts";

const ETX = 0x03;
const LF = 0x0a;
const CR = 0x0d;

const BACKSPACE = "\x08";
const TAB = "\t";
const ESCAPE = "\x1b";
const DELETE = "\x7f";

export type SecretLineStatus =
  | "unchanged"
  | "edited"
  | "submitted"
  | "cancelled";

/** The line typed at a hidden prompt, built from raw terminal bytes. */
export class SecretLine {
  readonly #decoder = new Utf8StreamDecoder();
  readonly #characters: string[] = [];
  #sequence: "none" | "escape" | "csi" | "ss3" = "none";

  get isEmpty(): boolean {
    return this.#characters.length === 0;
  }

  push(byte: number): SecretLineStatus {
    // Checked before decoding, so an unfinished escape sequence cannot trap the user.
    if (byte === ETX) return "cancelled";
    if (byte === CR || byte === LF) return "submitted";
    return this.#accept(this.#decoder.decode(Uint8Array.of(byte)));
  }

  finish(): string {
    this.#accept(this.#decoder.end());
    return this.#characters.join("");
  }

  #accept(text: string): SecretLineStatus {
    let edited = false;
    for (const character of text) {
      if (this.#consumesAsSequence(character)) continue;
      if (character === DELETE || character === BACKSPACE) {
        edited = this.#characters.pop() !== undefined || edited;
      } else if (!isIgnoredControl(character)) {
        this.#characters.push(character);
        edited = true;
      }
    }
    return edited ? "edited" : "unchanged";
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
        if (character === "[") this.#sequence = "csi";
        else if (character === "O") this.#sequence = "ss3";
        return this.#sequence !== "none";
      case "csi":
        if (character >= " " && character <= "?") this.#sequence = "csi";
        return character >= " " && character <= "~";
    }
  }
}

function isIgnoredControl(character: string): boolean {
  if (character === TAB) return false;
  return character < " " || (character >= "\x7f" && character <= "\x9f");
}
