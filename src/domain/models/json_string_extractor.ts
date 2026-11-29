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

export type JsonStringExtractionFailure =
  | "malformed"
  | "missing"
  | "not-a-string"
  | "duplicate";

export class JsonStringExtractionError extends Error {
  constructor(
    readonly reason: JsonStringExtractionFailure,
    readonly attribute: string,
    message: string,
  ) {
    super(message);
    this.name = "JsonStringExtractionError";
  }
}

/** UTF-16 units per slice by default, as the shell log encodes its output */
export const DEFAULT_EXTRACT_SLICE_UNITS = 1024 * 1024;

export interface JsonStringExtractorOptions {
  /** at least 2, so a slice held back on a high surrogate still moves forward */
  readonly maxSliceUnits?: number;
}

const EXPECT_TOP = 0;
const EXPECT_VALUE = 1;
const EXPECT_KEY_OR_END = 2;
const EXPECT_KEY = 3;
const EXPECT_COLON = 4;
const EXPECT_COMMA_OR_END = 5;
const EXPECT_VALUE_OR_END = 6;
const EXPECT_DONE = 7;

const TOKEN_NONE = 0;
const TOKEN_STRING = 1;
const TOKEN_LITERAL = 2;
const TOKEN_NUMBER = 3;

const ROLE_OTHER = 0;
const ROLE_TOP_KEY = 1;
const ROLE_TARGET = 2;

const ESCAPE_NONE = 0;
const ESCAPE_BACKSLASH = 1;
const ESCAPE_HEX = 2;

const NUMBER_MINUS = 0;
const NUMBER_ZERO = 1;
const NUMBER_INT = 2;
const NUMBER_DOT = 3;
const NUMBER_FRACTION = 4;
const NUMBER_E = 5;
const NUMBER_E_SIGN = 6;
const NUMBER_EXPONENT = 7;

const OBJECT = 1;
const ARRAY = 2;

// deno-lint-ignore no-control-regex
const STRING_SPECIAL = /["\\\u0000-\u001f]/g;

const SIMPLE_ESCAPES: Record<string, string> = {
  '"': '"',
  "\\": "\\",
  "/": "/",
  b: "\b",
  f: "\f",
  n: "\n",
  r: "\r",
  t: "\t",
};

function isHighSurrogate(unit: number): boolean {
  return unit >= 0xd800 && unit <= 0xdbff;
}

function isJsonWhitespace(c: string): boolean {
  return c === " " || c === "\n" || c === "\r" || c === "\t";
}

function isDigit(c: string): boolean {
  return c >= "0" && c <= "9";
}

/**
 * push-driven tokenizer over one JSON object that hands back the unescaped
 * value of one top-level string attribute in slices of at most maxSliceUnits,
 * never ending a slice inside a surrogate pair; the rest is validated and
 * dropped
 */
export class JsonStringAttributeExtractor {
  readonly #attribute: string;
  readonly #maxSliceUnits: number;
  readonly #decoder = new TextDecoder("utf-8", {
    fatal: true,
    ignoreBOM: true,
  });
  readonly #stack: number[] = [];
  #expect = EXPECT_TOP;
  #token = TOKEN_NONE;
  #role = ROLE_OTHER;
  #escape = ESCAPE_NONE;
  #hexValue = 0;
  #hexDigits = 0;
  #literal = "";
  #literalIndex = 0;
  #number = NUMBER_MINUS;
  #key = "";
  #keyOverflow = false;
  #nextValueIsTarget = false;
  #inKey = false;
  #found = false;
  #held = "";
  #out: string[] = [];
  #finished = false;

  constructor(attribute: string, options: JsonStringExtractorOptions = {}) {
    const max = options.maxSliceUnits ?? DEFAULT_EXTRACT_SLICE_UNITS;
    if (!Number.isSafeInteger(max) || max < 2) {
      throw new RangeError("maxSliceUnits must be an integer of at least 2");
    }
    this.#attribute = attribute;
    this.#maxSliceUnits = max;
  }

  /** units of the value held between slices; never above maxSliceUnits */
  get heldUnits(): number {
    return this.#held.length;
  }

  push(bytes: Uint8Array): string[] {
    if (this.#finished) throw new Error("the extractor has finished");
    this.#feed(this.#decode(bytes, true));
    return this.#take();
  }

  /** the last slices; throws when the input ended early or held no such string */
  finish(): string[] {
    if (this.#finished) throw new Error("the extractor has finished");
    this.#finished = true;
    this.#feed(this.#decode(new Uint8Array(), false));
    if (this.#expect !== EXPECT_DONE || this.#token !== TOKEN_NONE) {
      throw this.#malformed("the JSON ends before the object closes");
    }
    if (!this.#found) {
      throw new JsonStringExtractionError(
        "missing",
        this.#attribute,
        `the JSON object has no "${this.#attribute}" attribute`,
      );
    }
    return this.#take();
  }

  #decode(bytes: Uint8Array, stream: boolean): string {
    try {
      return this.#decoder.decode(bytes, { stream });
    } catch {
      throw this.#malformed("the content is not valid UTF-8");
    }
  }

  #take(): string[] {
    const out = this.#out;
    this.#out = [];
    return out;
  }

  #malformed(detail: string): JsonStringExtractionError {
    return new JsonStringExtractionError(
      "malformed",
      this.#attribute,
      `malformed JSON: ${detail}`,
    );
  }

  #feed(text: string): void {
    let i = 0;
    while (i < text.length) {
      switch (this.#token) {
        case TOKEN_STRING:
          i = this.#inString(text, i);
          break;
        case TOKEN_LITERAL:
          i = this.#inLiteral(text, i);
          break;
        case TOKEN_NUMBER:
          i = this.#inNumber(text, i);
          break;
        default:
          this.#between(text[i]);
          i++;
      }
    }
  }

  #between(c: string): void {
    if (isJsonWhitespace(c)) return;
    switch (this.#expect) {
      case EXPECT_TOP:
        if (c !== "{") throw this.#malformed("the top level is not an object");
        this.#stack.push(OBJECT);
        this.#expect = EXPECT_KEY_OR_END;
        return;
      case EXPECT_KEY_OR_END:
        if (c === "}") return this.#close();
        if (c === '"') return this.#startKey();
        throw this.#malformed(`expected a key or '}', found '${c}'`);
      case EXPECT_KEY:
        if (c === '"') return this.#startKey();
        throw this.#malformed(`expected a key, found '${c}'`);
      case EXPECT_COLON:
        if (c !== ":") throw this.#malformed(`expected ':', found '${c}'`);
        this.#expect = EXPECT_VALUE;
        return;
      case EXPECT_VALUE_OR_END:
        if (c === "]") return this.#close();
        return this.#startValue(c);
      case EXPECT_VALUE:
        return this.#startValue(c);
      case EXPECT_COMMA_OR_END: {
        const top = this.#stack[this.#stack.length - 1];
        if (c === ",") {
          this.#expect = top === OBJECT ? EXPECT_KEY : EXPECT_VALUE;
          return;
        }
        if ((c === "}" && top === OBJECT) || (c === "]" && top === ARRAY)) {
          return this.#close();
        }
        throw this.#malformed(`unexpected '${c}' after a value`);
      }
      default:
        throw this.#malformed(`unexpected '${c}' after the object`);
    }
  }

  #close(): void {
    this.#stack.pop();
    this.#valueDone();
  }

  #valueDone(): void {
    this.#expect = this.#stack.length === 0 ? EXPECT_DONE : EXPECT_COMMA_OR_END;
  }

  #startKey(): void {
    this.#token = TOKEN_STRING;
    this.#escape = ESCAPE_NONE;
    this.#inKey = true;
    if (this.#stack.length === 1) {
      this.#role = ROLE_TOP_KEY;
      this.#key = "";
      this.#keyOverflow = false;
    } else {
      this.#role = ROLE_OTHER;
    }
  }

  #startValue(c: string): void {
    const target = this.#nextValueIsTarget;
    this.#nextValueIsTarget = false;
    if (target && c !== '"') {
      throw new JsonStringExtractionError(
        "not-a-string",
        this.#attribute,
        `the "${this.#attribute}" attribute is not a string`,
      );
    }
    if (c === '"') {
      this.#token = TOKEN_STRING;
      this.#escape = ESCAPE_NONE;
      this.#role = target ? ROLE_TARGET : ROLE_OTHER;
    } else if (c === "{") {
      this.#stack.push(OBJECT);
      this.#expect = EXPECT_KEY_OR_END;
    } else if (c === "[") {
      this.#stack.push(ARRAY);
      this.#expect = EXPECT_VALUE_OR_END;
    } else if (c === "t" || c === "f" || c === "n") {
      this.#token = TOKEN_LITERAL;
      this.#literal = c === "t" ? "true" : c === "f" ? "false" : "null";
      this.#literalIndex = 1;
    } else if (c === "-") {
      this.#token = TOKEN_NUMBER;
      this.#number = NUMBER_MINUS;
    } else if (isDigit(c)) {
      this.#token = TOKEN_NUMBER;
      this.#number = c === "0" ? NUMBER_ZERO : NUMBER_INT;
    } else {
      throw this.#malformed(`unexpected '${c}' where a value belongs`);
    }
  }

  #inString(text: string, start: number): number {
    let i = start;
    while (i < text.length) {
      if (this.#escape === ESCAPE_BACKSLASH) {
        const c = text[i++];
        if (c === "u") {
          this.#escape = ESCAPE_HEX;
          this.#hexValue = 0;
          this.#hexDigits = 0;
          continue;
        }
        const unescaped = SIMPLE_ESCAPES[c];
        if (unescaped === undefined) {
          throw this.#malformed(`invalid escape '\\${c}'`);
        }
        this.#escape = ESCAPE_NONE;
        this.#append(unescaped);
        continue;
      }
      if (this.#escape === ESCAPE_HEX) {
        const digit = parseInt(text[i++], 16);
        if (Number.isNaN(digit)) throw this.#malformed("invalid \\u escape");
        this.#hexValue = this.#hexValue * 16 + digit;
        if (++this.#hexDigits === 4) {
          this.#escape = ESCAPE_NONE;
          this.#append(String.fromCharCode(this.#hexValue));
        }
        continue;
      }
      STRING_SPECIAL.lastIndex = i;
      const special = STRING_SPECIAL.exec(text);
      const end = special === null ? text.length : special.index;
      if (end > i) this.#append(text.slice(i, end));
      if (special === null) return text.length;
      i = end + 1;
      const c = special[0];
      if (c === "\\") {
        this.#escape = ESCAPE_BACKSLASH;
      } else if (c === '"') {
        this.#endString();
        return i;
      } else {
        throw this.#malformed("a control character inside a string");
      }
    }
    return i;
  }

  #append(text: string): void {
    if (this.#role === ROLE_TARGET) {
      this.#appendTarget(text);
    } else if (this.#role === ROLE_TOP_KEY && !this.#keyOverflow) {
      // a key longer than the attribute cannot match, so it is never held whole
      if (this.#key.length + text.length > this.#attribute.length) {
        this.#keyOverflow = true;
        this.#key = "";
      } else {
        this.#key += text;
      }
    }
  }

  #appendTarget(text: string): void {
    let rest = text;
    while (rest.length > 0) {
      const room = this.#maxSliceUnits - this.#held.length;
      if (rest.length <= room) {
        this.#held += rest;
        return;
      }
      this.#held += rest.slice(0, room);
      rest = rest.slice(room);
      this.#emitHeld(false);
    }
  }

  #emitHeld(final: boolean): void {
    const held = this.#held;
    if (held.length === 0) return;
    if (!final && isHighSurrogate(held.charCodeAt(held.length - 1))) {
      if (held.length > 1) this.#out.push(held.slice(0, -1));
      this.#held = held.slice(-1);
      return;
    }
    this.#out.push(held);
    this.#held = "";
  }

  #endString(): void {
    this.#token = TOKEN_NONE;
    const role = this.#role;
    this.#role = ROLE_OTHER;
    if (this.#inKey) {
      this.#inKey = false;
      this.#expect = EXPECT_COLON;
      if (role === ROLE_TOP_KEY) this.#topKeyDone();
      return;
    }
    if (role === ROLE_TARGET) this.#emitHeld(true);
    this.#valueDone();
  }

  #topKeyDone(): void {
    const matched = !this.#keyOverflow && this.#key === this.#attribute;
    this.#key = "";
    if (!matched) return;
    // a second one would replace the first, which has already gone out
    if (this.#found) {
      throw new JsonStringExtractionError(
        "duplicate",
        this.#attribute,
        `the JSON object has the "${this.#attribute}" attribute twice`,
      );
    }
    this.#found = true;
    this.#nextValueIsTarget = true;
  }

  #inLiteral(text: string, start: number): number {
    let i = start;
    while (i < text.length && this.#literalIndex < this.#literal.length) {
      if (text[i] !== this.#literal[this.#literalIndex]) {
        throw this.#malformed(`invalid literal, expected '${this.#literal}'`);
      }
      i++;
      this.#literalIndex++;
    }
    if (this.#literalIndex === this.#literal.length) {
      this.#token = TOKEN_NONE;
      this.#valueDone();
    }
    return i;
  }

  #inNumber(text: string, start: number): number {
    let i = start;
    while (i < text.length) {
      const c = text[i];
      const next = this.#numberStep(c);
      if (next === -1) {
        if (
          this.#number !== NUMBER_ZERO && this.#number !== NUMBER_INT &&
          this.#number !== NUMBER_FRACTION && this.#number !== NUMBER_EXPONENT
        ) {
          throw this.#malformed("an incomplete number");
        }
        this.#token = TOKEN_NONE;
        this.#valueDone();
        return i;
      }
      this.#number = next;
      i++;
    }
    return i;
  }

  #numberStep(c: string): number {
    const digit = isDigit(c);
    switch (this.#number) {
      case NUMBER_MINUS:
        if (c === "0") return NUMBER_ZERO;
        if (digit) return NUMBER_INT;
        throw this.#malformed("an incomplete number");
      case NUMBER_ZERO:
      case NUMBER_INT:
        if (digit && this.#number === NUMBER_INT) return NUMBER_INT;
        if (digit) throw this.#malformed("a number with a leading zero");
        if (c === ".") return NUMBER_DOT;
        if (c === "e" || c === "E") return NUMBER_E;
        return -1;
      case NUMBER_DOT:
        if (digit) return NUMBER_FRACTION;
        throw this.#malformed("an incomplete number");
      case NUMBER_FRACTION:
        if (digit) return NUMBER_FRACTION;
        if (c === "e" || c === "E") return NUMBER_E;
        return -1;
      case NUMBER_E:
        if (c === "+" || c === "-") return NUMBER_E_SIGN;
        if (digit) return NUMBER_EXPONENT;
        throw this.#malformed("an incomplete number");
      case NUMBER_E_SIGN:
        if (digit) return NUMBER_EXPONENT;
        throw this.#malformed("an incomplete number");
      default:
        return digit ? NUMBER_EXPONENT : -1;
    }
  }
}

/**
 * the value of one top-level string attribute of the JSON object the source
 * holds, in slices as the source is read; the whole source is validated, so a
 * malformed tail fails after the value's slices have gone out
 */
export async function* extractJsonStringAttribute(
  source: AsyncIterable<Uint8Array>,
  attribute: string,
  options?: JsonStringExtractorOptions,
): AsyncGenerator<string> {
  const extractor = new JsonStringAttributeExtractor(attribute, options);
  for await (const chunk of source) {
    yield* extractor.push(chunk);
  }
  yield* extractor.finish();
}
