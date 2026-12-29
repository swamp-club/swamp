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

export interface TagFilter {
  readonly key: string;
  /** absent: the filter holds for any value of the key */
  readonly value?: string;
}

export type QueryToken =
  | { readonly kind: "term"; readonly text: string }
  | { readonly kind: "filter"; readonly prefix: string; readonly value: string }
  | { readonly kind: "tag"; readonly filter: TagFilter };

export const TAG_PREFIX = "tag:";
export const WORKSPACE_PREFIX = "workspace:";

interface TokenChar {
  readonly ch: string;
  readonly quoted: boolean;
}

function isSpace(ch: string): boolean {
  return /\s/.test(ch);
}

// One pass over the text: the query may come from a remote client.
function scan(
  text: string,
): { tokens: TokenChar[][]; unclosedQuote: boolean } {
  const tokens: TokenChar[][] = [];
  let current: TokenChar[] | undefined;
  let inQuote = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuote) {
      if (ch === '"') {
        inQuote = false;
      } else if (
        ch === "\\" && (text[i + 1] === '"' || text[i + 1] === "\\")
      ) {
        i++;
        current!.push({ ch: text[i], quoted: true });
      } else {
        current!.push({ ch, quoted: true });
      }
      continue;
    }
    if (isSpace(ch)) {
      if (current) tokens.push(current);
      current = undefined;
      continue;
    }
    current ??= [];
    if (ch === '"') {
      inQuote = true;
    } else {
      current.push({ ch, quoted: false });
    }
  }
  if (current) tokens.push(current);
  return { tokens, unclosedQuote: inQuote };
}

function textOf(chars: readonly TokenChar[]): string {
  return chars.map((c) => c.ch).join("");
}

// ASCII-only folding: full Unicode folding maps the Kelvin sign onto "k"
function asciiLower(ch: string): string {
  return ch >= "A" && ch <= "Z"
    ? String.fromCharCode(ch.charCodeAt(0) + 32)
    : ch;
}

/** Filter names ignore case: `TAG:k` is the filter `tag:k`. Prefixes are lowercase. */
export function startsWithFilterPrefix(text: string, prefix: string): boolean {
  if (text.length < prefix.length) return false;
  for (let i = 0; i < prefix.length; i++) {
    if (asciiLower(text[i]) !== prefix[i]) return false;
  }
  return true;
}

function hasUnquotedPrefix(chars: readonly TokenChar[], prefix: string) {
  if (chars.length < prefix.length) return false;
  for (let i = 0; i < prefix.length; i++) {
    if (chars[i].quoted || asciiLower(chars[i].ch) !== prefix[i]) return false;
  }
  return true;
}

function tagFilterOf(rest: readonly TokenChar[]): TagFilter | undefined {
  const eq = rest.findIndex((c) => !c.quoted && c.ch === "=");
  if (eq === -1) {
    return rest.length > 0 ? { key: textOf(rest) } : undefined;
  }
  if (eq > 0 && eq < rest.length - 1) {
    return {
      key: textOf(rest.slice(0, eq)),
      value: textOf(rest.slice(eq + 1)),
    };
  }
  return undefined;
}

/** Never throws. A prefix the caller does not pass, or one with an empty value, reads as free text. */
export function splitQueryTokens(
  text: string,
  prefixes: readonly string[],
): QueryToken[] {
  const tokens: QueryToken[] = [];
  for (const chars of scan(text).tokens) {
    if (chars.length === 0) continue;
    const prefix = prefixes.find((p) => hasUnquotedPrefix(chars, p));
    if (prefix === TAG_PREFIX) {
      const filter = tagFilterOf(chars.slice(prefix.length));
      if (filter) {
        tokens.push({ kind: "tag", filter });
        continue;
      }
    } else if (prefix !== undefined) {
      const value = textOf(chars.slice(prefix.length));
      if (value.length > 0) {
        tokens.push({ kind: "filter", prefix, value });
        continue;
      }
    }
    tokens.push({ kind: "term", text: textOf(chars) });
  }
  return tokens;
}

function quote(text: string): string {
  return `"${text.replace(/[\\"]/g, (c) => `\\${c}`)}"`;
}

function needsQuote(text: string): boolean {
  return /[\s"\\]/.test(text);
}

function printValue(text: string): string {
  return needsQuote(text) ? quote(text) : text;
}

// a split filter stays a filter; any other part becomes one phrase
function requoteArgument(part: string, prefixes: readonly string[]): string {
  const prefix = prefixes.find((p) => startsWithFilterPrefix(part, p));
  const rest = prefix === undefined ? "" : part.slice(prefix.length);
  if (prefix === undefined || rest.length === 0 || /^\s/.test(rest)) {
    return quote(part);
  }
  if (prefix !== TAG_PREFIX) return printQueryFilter(prefix, rest);
  const eq = rest.indexOf("=");
  if (eq === -1) return printTagFilter({ key: rest });
  if (eq > 0 && eq < rest.length - 1) {
    return printTagFilter({
      key: rest.slice(0, eq),
      value: rest.slice(eq + 1),
    });
  }
  return quote(part);
}

// an unclosed quote would run on into the arguments joined after this one
function readsAsOneToken(part: string): boolean {
  const { tokens, unclosedQuote } = scan(part);
  return tokens.length <= 1 && !unclosedQuote;
}

/** A lone part is the whole query, so its quoting is never rewritten. */
export function joinQueryArguments(
  parts: readonly string[],
  prefixes: readonly string[],
): string {
  if (parts.length === 1) return parts[0];
  return parts.map((part) =>
    readsAsOneToken(part) ? part : requoteArgument(part, prefixes)
  ).join(" ");
}

export function printQueryTerm(
  term: string,
  prefixes: readonly string[],
): string {
  return needsQuote(term) ||
      prefixes.some((p) => startsWithFilterPrefix(term, p))
    ? quote(term)
    : term;
}

export function printQueryFilter(prefix: string, value: string): string {
  return `${prefix}${printValue(value)}`;
}

export function printTagFilter(tag: TagFilter): string {
  const key = needsQuote(tag.key) || tag.key.includes("=")
    ? quote(tag.key)
    : tag.key;
  return tag.value === undefined
    ? `${TAG_PREFIX}${key}`
    : `${TAG_PREFIX}${key}=${printValue(tag.value)}`;
}
