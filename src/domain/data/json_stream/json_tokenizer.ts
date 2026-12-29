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

export interface JsonEventHandler {
  /**
   * called as each value starts (the root, a member after its key, an array
   * element); false skips the value: it is still checked, never built
   */
  keep(): boolean;
  /** raw bytes held so far of a kept string or key that spans chunks */
  buffering?(heldBytes: number): void;
  /** called before the raw bytes of a kept string or key are decoded */
  decoding?(bytes: number): void;
  key(key: string): void;
  startObject(): void;
  endObject(): void;
  startArray(): void;
  endArray(): void;
  scalar(value: string | number | boolean | null): void;
}

export class JsonSyntaxError extends Error {
  constructor(reason: string, readonly offset: number) {
    super(`Invalid JSON at byte ${offset}: ${reason}`);
    this.name = "JsonSyntaxError";
  }
}

export interface JsonTokenizerOptions {
  maxDepth?: number;
}

export const DEFAULT_MAX_DEPTH = 100_000;

const VALUE = 0;
const ARRAY_FIRST = 1;
const OBJECT_FIRST_KEY = 2;
const OBJECT_KEY = 3;
const COLON = 4;
const AFTER_VALUE = 5;
const END = 6;
const STRING = 7;
const STRING_ESCAPE = 8;
const STRING_HEX = 9;
const NUMBER = 10;
const LITERAL = 11;

const OBJECT = 0;
const ARRAY = 1;

const BOM = [0xef, 0xbb, 0xbf];

const SIMPLE_ESCAPES: Record<number, string> = {
  0x22: '"',
  0x5c: "\\",
  0x2f: "/",
  0x62: "\b",
  0x66: "\f",
  0x6e: "\n",
  0x72: "\r",
  0x74: "\t",
};

// number grammar states; 2, 3, 5 and 8 may end a number
const N_START = 0;
const N_MINUS = 1;
const N_ZERO = 2;
const N_INT = 3;
const N_DOT = 4;
const N_FRAC = 5;
const N_EXP = 6;
const N_EXP_SIGN = 7;
const N_EXP_DIGITS = 8;

function isWhitespace(b: number): boolean {
  return b === 0x20 || b === 0x0a || b === 0x0d || b === 0x09;
}

function isDigit(b: number): boolean {
  return b >= 0x30 && b <= 0x39;
}

function isNumberByte(b: number): boolean {
  return isDigit(b) || b === 0x2e || b === 0x65 || b === 0x45 ||
    b === 0x2b || b === 0x2d;
}

function hexValue(b: number): number {
  if (b >= 0x30 && b <= 0x39) return b - 0x30;
  if (b >= 0x61 && b <= 0x66) return b - 0x57;
  if (b >= 0x41 && b <= 0x46) return b - 0x37;
  return -1;
}

/**
 * a push parser for RFC 8259 JSON over byte chunks split anywhere; strings
 * decode as `JSON.parse(new TextDecoder().decode(bytes))` would read them: a
 * BOM opening the document is dropped, a U+FEFF inside a string is kept
 */
export class JsonTokenizer {
  readonly #handler: JsonEventHandler;
  readonly #maxDepth: number;
  // ignoreBOM: write() skips the document BOM; a U+FEFF inside a string is text
  readonly #decoder = new TextDecoder("utf-8", { ignoreBOM: true });
  #state = VALUE;
  readonly #stack: number[] = [];
  #skipping = false;
  #skipDepth = 0;
  #offset = 0;
  #bomMatched = 0;
  #started = false;
  #isKey = false;
  #text = "";
  #rawParts: Uint8Array[] = [];
  #rawHeld = 0;
  #rawStart = -1;
  #hex = 0;
  #hexCount = 0;
  #number = "";
  #numberState = N_START;
  #literal = "";
  #literalPos = 0;

  constructor(handler: JsonEventHandler, options: JsonTokenizerOptions = {}) {
    this.#handler = handler;
    this.#maxDepth = options.maxDepth ?? DEFAULT_MAX_DEPTH;
  }

  write(chunk: Uint8Array): void {
    let i = 0;
    if (!this.#started) {
      while (i < chunk.length && this.#bomMatched < BOM.length) {
        if (chunk[i] !== BOM[this.#bomMatched]) {
          if (this.#bomMatched > 0) this.#fail("unexpected byte", i);
          this.#bomMatched = BOM.length;
          break;
        }
        this.#bomMatched++;
        i++;
      }
      if (this.#bomMatched < BOM.length) {
        this.#offset += chunk.length;
        return;
      }
      this.#started = true;
    }
    if (this.#state === STRING) this.#rawStart = i;
    for (; i < chunk.length; i++) {
      const b = chunk[i];
      switch (this.#state) {
        case VALUE:
          if (!isWhitespace(b)) this.#beginValue(b, i);
          break;
        case ARRAY_FIRST:
          if (isWhitespace(b)) break;
          if (b === 0x5d) this.#close(b, i);
          else this.#beginValue(b, i);
          break;
        case OBJECT_FIRST_KEY:
          if (isWhitespace(b)) break;
          if (b === 0x7d) this.#close(b, i);
          else if (b === 0x22) this.#beginString(true, i);
          else this.#fail("expected a key or }", i);
          break;
        case OBJECT_KEY:
          if (isWhitespace(b)) break;
          if (b === 0x22) this.#beginString(true, i);
          else this.#fail("expected a key", i);
          break;
        case COLON:
          if (isWhitespace(b)) break;
          if (b === 0x3a) this.#state = VALUE;
          else this.#fail("expected :", i);
          break;
        case AFTER_VALUE:
          if (isWhitespace(b)) break;
          if (b === 0x2c) {
            this.#state = this.#stack[this.#stack.length - 1] === OBJECT
              ? OBJECT_KEY
              : VALUE;
          } else if (b === 0x5d || b === 0x7d) this.#close(b, i);
          else this.#fail("expected , or a closing bracket", i);
          break;
        case END:
          if (!isWhitespace(b)) {
            this.#fail("unexpected data after the value", i);
          }
          break;
        case STRING:
          if (b === 0x22) this.#endString(chunk, i);
          else if (b === 0x5c) {
            this.#flushRaw(chunk, i);
            this.#state = STRING_ESCAPE;
          } else if (b < 0x20) this.#fail("control character in string", i);
          break;
        case STRING_ESCAPE: {
          if (b === 0x75) {
            this.#hex = 0;
            this.#hexCount = 0;
            this.#state = STRING_HEX;
            break;
          }
          const escaped = SIMPLE_ESCAPES[b];
          if (escaped === undefined) this.#fail("invalid escape", i);
          if (!this.#skipping) this.#text += escaped;
          this.#rawStart = i + 1;
          this.#state = STRING;
          break;
        }
        case STRING_HEX: {
          const value = hexValue(b);
          if (value < 0) this.#fail("invalid \\u escape", i);
          this.#hex = this.#hex * 16 + value;
          if (++this.#hexCount === 4) {
            if (!this.#skipping) this.#text += String.fromCharCode(this.#hex);
            this.#rawStart = i + 1;
            this.#state = STRING;
          }
          break;
        }
        case NUMBER:
          if (isNumberByte(b)) this.#numberByte(b, i);
          else {
            this.#endNumber(i);
            i--;
          }
          break;
        case LITERAL:
          if (b !== this.#literal.charCodeAt(this.#literalPos)) {
            this.#fail(`invalid literal, expected ${this.#literal}`, i);
          }
          if (++this.#literalPos === this.#literal.length) {
            this.#scalar(
              this.#literal === "true"
                ? true
                : this.#literal === "false"
                ? false
                : null,
            );
          }
          break;
      }
    }
    if (this.#state === STRING && !this.#skipping && this.#rawStart >= 0) {
      if (this.#rawStart < chunk.length) {
        const part = chunk.slice(this.#rawStart);
        this.#rawParts.push(part);
        this.#rawHeld += part.length;
        this.#handler.buffering?.(this.#rawHeld);
      }
    }
    this.#offset += chunk.length;
  }

  end(): void {
    if (this.#state === NUMBER) this.#endNumber(0);
    if (this.#state !== END) {
      throw new JsonSyntaxError("unexpected end of input", this.#offset);
    }
  }

  #fail(reason: string, i: number): never {
    throw new JsonSyntaxError(reason, this.#offset + i);
  }

  #beginValue(b: number, i: number): void {
    if (!this.#skipping && !this.#handler.keep()) {
      this.#skipping = true;
      this.#skipDepth = this.#stack.length;
    }
    switch (b) {
      case 0x7b:
        this.#push(OBJECT, i);
        if (!this.#skipping) this.#handler.startObject();
        this.#state = OBJECT_FIRST_KEY;
        return;
      case 0x5b:
        this.#push(ARRAY, i);
        if (!this.#skipping) this.#handler.startArray();
        this.#state = ARRAY_FIRST;
        return;
      case 0x22:
        this.#beginString(false, i);
        return;
      case 0x74:
      case 0x66:
      case 0x6e:
        this.#literal = b === 0x74 ? "true" : b === 0x66 ? "false" : "null";
        this.#literalPos = 1;
        this.#state = LITERAL;
        return;
    }
    if (b === 0x2d || isDigit(b)) {
      this.#number = "";
      this.#numberState = N_START;
      this.#state = NUMBER;
      this.#numberByte(b, i);
      return;
    }
    this.#fail("expected a value", i);
  }

  #push(kind: number, i: number): void {
    if (this.#stack.length >= this.#maxDepth) {
      this.#fail(`nesting deeper than ${this.#maxDepth}`, i);
    }
    this.#stack.push(kind);
  }

  #close(b: number, i: number): void {
    const top = this.#stack[this.#stack.length - 1];
    if ((b === 0x7d) !== (top === OBJECT)) {
      this.#fail("mismatched closing bracket", i);
    }
    this.#stack.pop();
    if (!this.#skipping) {
      if (top === OBJECT) this.#handler.endObject();
      else this.#handler.endArray();
    }
    this.#valueDone();
  }

  #valueDone(): void {
    if (this.#skipping && this.#stack.length === this.#skipDepth) {
      this.#skipping = false;
    }
    this.#state = this.#stack.length === 0 ? END : AFTER_VALUE;
  }

  #scalar(value: string | number | boolean | null): void {
    if (!this.#skipping) this.#handler.scalar(value);
    this.#valueDone();
  }

  #beginString(isKey: boolean, i: number): void {
    this.#isKey = isKey;
    this.#text = "";
    this.#rawParts = [];
    this.#rawHeld = 0;
    this.#rawStart = i + 1;
    this.#state = STRING;
  }

  #flushRaw(chunk: Uint8Array, end: number): void {
    if (this.#skipping) return;
    const tail = chunk.subarray(this.#rawStart, end);
    if (this.#rawParts.length === 0) {
      if (tail.length === 0) return;
      this.#handler.decoding?.(tail.length);
      this.#text += this.#decoder.decode(tail);
      return;
    }
    const total = this.#rawHeld + tail.length;
    this.#handler.decoding?.(total);
    const joined = new Uint8Array(total);
    let at = 0;
    for (const part of this.#rawParts) {
      joined.set(part, at);
      at += part.length;
    }
    joined.set(tail, at);
    this.#rawParts = [];
    this.#rawHeld = 0;
    this.#text += this.#decoder.decode(joined);
  }

  #endString(chunk: Uint8Array, i: number): void {
    this.#flushRaw(chunk, i);
    const text = this.#text;
    this.#text = "";
    this.#rawStart = -1;
    if (this.#isKey) {
      if (!this.#skipping) this.#handler.key(text);
      this.#state = COLON;
    } else {
      this.#scalar(text);
    }
  }

  #numberByte(b: number, i: number): void {
    const digit = isDigit(b);
    const exp = b === 0x65 || b === 0x45;
    const sign = b === 0x2b || b === 0x2d;
    let next = -1;
    switch (this.#numberState) {
      case N_START:
        next = b === 0x2d ? N_MINUS : b === 0x30 ? N_ZERO : digit ? N_INT : -1;
        break;
      case N_MINUS:
        next = b === 0x30 ? N_ZERO : digit ? N_INT : -1;
        break;
      case N_ZERO:
        next = b === 0x2e ? N_DOT : exp ? N_EXP : -1;
        break;
      case N_INT:
        next = digit ? N_INT : b === 0x2e ? N_DOT : exp ? N_EXP : -1;
        break;
      case N_DOT:
        next = digit ? N_FRAC : -1;
        break;
      case N_FRAC:
        next = digit ? N_FRAC : exp ? N_EXP : -1;
        break;
      case N_EXP:
        next = sign ? N_EXP_SIGN : digit ? N_EXP_DIGITS : -1;
        break;
      case N_EXP_SIGN:
      case N_EXP_DIGITS:
        next = digit ? N_EXP_DIGITS : -1;
        break;
    }
    if (next < 0) this.#fail("invalid number", i);
    this.#numberState = next;
    if (!this.#skipping) this.#number += String.fromCharCode(b);
  }

  #endNumber(i: number): void {
    const s = this.#numberState;
    if (s !== N_ZERO && s !== N_INT && s !== N_FRAC && s !== N_EXP_DIGITS) {
      this.#fail("incomplete number", i);
    }
    const text = this.#number;
    this.#number = "";
    this.#scalar(this.#skipping ? 0 : Number(text));
  }
}
