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
const QUOTES = new Set(['"', "'", "`", "$"]);

const LETTERS: Readonly<Record<string, string>> = {
  "\n": "n",
  "\r": "r",
  "\t": "t",
  "\b": "b",
  "\f": "f",
  "\v": "v",
};

type Part =
  | { readonly kind: "text"; readonly text: string }
  /** a run of at least `least` backslashes, then `char` when there is one */
  | { readonly kind: "quoted"; readonly least: number; readonly char: string }
  /** a control character, as it is or as an escape such as \n, \x0a, \u000a */
  | {
    readonly kind: "control";
    readonly least: number;
    readonly char: string;
    /** the tabs and spaces that follow a line break in the secret */
    readonly indent: readonly Part[];
  };

/** the text ends before it can be told, and more of it may follow */
const MORE = "more";

/** where a part ends in the text, or undefined when it is not there */
type End = number | typeof MORE | undefined;

/**
 * finds one secret in text however often the text was escaped, as JSON or by
 * an inspector. Each opening is searched for once along the text, and a run of
 * backslashes is read whole, never from each place inside it
 */
export class SecretPattern {
  private readonly parts: readonly Part[];

  constructor(readonly value: string) {
    this.parts = partsOf(value);
  }

  occursIn(text: string): boolean {
    return this.isPlain
      ? text.includes(this.value)
      : this.next(text, new Starts(this.parts[0], text), 0) !== undefined;
  }

  matchesIn(text: string): { start: number; end: number }[] {
    const starts = new Starts(this.parts[0], text);
    const matches: { start: number; end: number }[] = [];
    for (
      let match = this.next(text, starts, 0);
      match !== undefined;
      match = this.next(text, starts, match.end)
    ) matches.push(match);
    return matches;
  }

  /**
   * replaces in the start of a longer text: `rest` is what a secret may still
   * begin in, to be put before the text that follows
   */
  replaceInStart(
    text: string,
    standIn: string,
  ): { done: string; rest: string; found: boolean } {
    const starts = new Starts(this.parts[0], text);
    let done = "";
    let from = 0;
    let found = false;
    while (true) {
      const match = this.nextOrMore(text, starts, from, true);
      if (match === undefined) break;
      done += text.slice(from, match.start);
      if (match.end === MORE) {
        return { done, rest: text.slice(match.start), found };
      }
      done += standIn;
      from = match.end;
      found = true;
    }
    const held = starts.partialAtEnd(from);
    return {
      done: done + text.slice(from, held),
      rest: text.slice(held),
      found,
    };
  }

  replaceIn(text: string, standIn: string): string {
    if (this.isPlain) {
      return text.includes(this.value)
        ? text.split(this.value).join(standIn)
        : text;
    }
    const starts = new Starts(this.parts[0], text);
    let result = "";
    let from = 0;
    for (
      let match = this.next(text, starts, 0);
      match !== undefined;
      match = this.next(text, starts, from)
    ) {
      result += text.slice(from, match.start) + standIn;
      from = match.end;
    }
    return from === 0 ? text : result + text.slice(from);
  }

  private get isPlain(): boolean {
    return this.parts.length === 1 && this.parts[0].kind === "text";
  }

  private next(
    text: string,
    starts: Starts,
    from: number,
  ): { start: number; end: number } | undefined {
    const match = this.nextOrMore(text, starts, from, false);
    return match === undefined || match.end === MORE
      ? undefined
      : { start: match.start, end: match.end };
  }

  private nextOrMore(
    text: string,
    starts: Starts,
    from: number,
    open: boolean,
  ): { start: number; end: number | typeof MORE } | undefined {
    for (
      let start = starts.next(from);
      start !== -1;
      start = starts.next(Math.max(start + 1, endOfRun(text, start, "\\")))
    ) {
      const end = endOfParts(this.parts, text, start, open);
      if (end !== undefined) return { start, end };
    }
    return undefined;
  }
}

const ESCAPE = /\\(?:u([0-9a-fA-F]{4})|(["\\/bfnrt]))/g;

const CHARACTERS: Readonly<Record<string, string>> = Object.fromEntries(
  Object.entries(LETTERS).map(([character, letter]) => [letter, character]),
);

export function unescapedOnce(value: string): string {
  return value.replace(
    ESCAPE,
    (_, hex: string | undefined, letter: string) =>
      hex === undefined
        ? CHARACTERS[letter] ?? letter
        : String.fromCharCode(parseInt(hex, 16)),
  );
}

function partsOf(value: string): Part[] {
  const parts: Part[] = [];
  let plain = "";
  const add = (part: Part) => {
    if (plain !== "") parts.push({ kind: "text", text: plain });
    plain = "";
    parts.push(part);
  };
  for (let i = 0; i < value.length;) {
    const least = endOfRun(value, i, "\\") - i;
    i += least;
    const char = value[i] ?? "";
    if (QUOTES.has(char)) {
      add({ kind: "quoted", least, char });
      i++;
    } else if (isEscapedCharacter(value, i)) {
      i++;
      const indent = char === "\n" ? value.slice(i, endOfIndent(value, i)) : "";
      add({
        kind: "control",
        least,
        char,
        indent: partsOf(indent),
      });
      i += indent.length;
    } else {
      if (least > 0) add({ kind: "quoted", least, char: "" });
      plain += char;
      i++;
    }
  }
  if (plain !== "") parts.push({ kind: "text", text: plain });
  return parts;
}

/** control characters and unpaired surrogates, which JSON or an inspector escapes */
function isEscapedCharacter(text: string, at: number): boolean {
  const code = text.charCodeAt(at);
  if (code < 0x20 || (code >= 0x7f && code < 0xa0)) return true;
  if (code >= 0xd800 && code < 0xdc00) {
    const low = text.charCodeAt(at + 1);
    return !(low >= 0xdc00 && low < 0xe000);
  }
  if (code >= 0xdc00 && code < 0xe000) {
    const high = text.charCodeAt(at - 1);
    return !(high >= 0xd800 && high < 0xdc00);
  }
  return false;
}

/** the character unescaped; UTF-8 cannot hold an unpaired surrogate and replaces it */
function spellingsOf(char: string): readonly string[] {
  const code = char.charCodeAt(0);
  return code >= 0xd800 && code < 0xe000 ? [char, "\ufffd"] : [char];
}

/**
 * the places a match may start, in order. Each opening keeps its last find, and
 * is searched for again only from beyond it
 */
class Starts {
  private readonly openings: readonly string[];
  private readonly found: number[];

  constructor(first: Part, private readonly text: string) {
    this.openings = first.kind === "text"
      ? [first.text]
      : first.least === 0
      ? ["\\", ...spellingsOf(first.char)]
      : ["\\"];
    this.found = this.openings.map((opening) => text.indexOf(opening));
  }

  /** the first at or after from, or -1; from never goes back */
  next(from: number): number {
    let nearest = -1;
    for (let i = 0; i < this.found.length; i++) {
      if (this.found[i] !== -1 && this.found[i] < from) {
        this.found[i] = this.text.indexOf(this.openings[i], from);
      }
      const at = this.found[i];
      if (at !== -1 && (nearest === -1 || at < nearest)) nearest = at;
    }
    return nearest;
  }

  /** where the end of the text may be the start of an opening, or its length */
  partialAtEnd(from: number): number {
    const { length } = this.text;
    let nearest = length;
    for (const opening of this.openings) {
      for (
        let at = this.text.indexOf(
          opening[0],
          Math.max(from, length - opening.length + 1),
        );
        at !== -1 && at < nearest;
        at = this.text.indexOf(opening[0], at + 1)
      ) if (opening.startsWith(this.text.slice(at))) nearest = at;
    }
    return nearest;
  }
}

function endOfParts(
  parts: readonly Part[],
  text: string,
  start: number,
  open: boolean,
): End {
  let at = start;
  for (const part of parts) {
    const end = endOfPart(part, text, at, open);
    if (typeof end !== "number") return end;
    at = end;
  }
  return at;
}

/** the end of literal text, which the text may stop short of */
function endOfText(
  literal: string,
  text: string,
  start: number,
  open: boolean,
): End {
  if (text.startsWith(literal, start)) return start + literal.length;
  return open && text.length - start < literal.length &&
      literal.startsWith(text.slice(start))
    ? MORE
    : undefined;
}

function endOfPart(
  part: Part,
  text: string,
  start: number,
  open: boolean,
): End {
  if (part.kind === "text") return endOfText(part.text, text, start, open);
  const at = endOfRun(text, start, "\\");
  if (open && at === text.length) return MORE;
  const run = at - start;
  if (run < part.least) return undefined;
  if (part.kind === "quoted") {
    return text.startsWith(part.char, at) ? at + part.char.length : undefined;
  }
  if (
    spellingsOf(part.char).includes(text[at]) && (part.least > 0 || run === 0)
  ) {
    return endAfterIndent(part, text, at + 1, open);
  }
  const end = run === 0 ? undefined : endOfEscape(part.char, text, at, open);
  return typeof end === "number" ? endAfterIndent(part, text, end, open) : end;
}

/** a nested error is indented at every line, so more tabs and spaces may come first */
function endAfterIndent(
  { char, indent }: Extract<Part, { kind: "control" }>,
  text: string,
  start: number,
  open: boolean,
): End {
  if (char !== "\n") return start;
  const last = endOfIndent(text, start);
  if (open && last === text.length) return MORE;
  for (let at = last; at >= start; at--) {
    const end = endOfParts(indent, text, at, open);
    if (end !== undefined) return end;
  }
  return undefined;
}

function endOfEscape(
  char: string,
  text: string,
  at: number,
  open: boolean,
): End {
  if (text[at] === LETTERS[char]) return at + 1;
  const digits = text[at] === "u" ? 4 : text[at] === "x" ? 2 : 0;
  if (digits === 0) return undefined;
  const hex = char.charCodeAt(0).toString(16).padStart(digits, "0");
  const end = at + 1 + digits;
  const shown = text.slice(at + 1, end).toLowerCase();
  if (shown === hex) return end;
  return open && end > text.length && hex.startsWith(shown) ? MORE : undefined;
}

function endOfRun(text: string, start: number, char: string): number {
  let end = start;
  while (text[end] === char) end++;
  return end;
}

function endOfIndent(text: string, start: number): number {
  let end = start;
  while (text[end] === " " || text[end] === "\t") end++;
  return end;
}
