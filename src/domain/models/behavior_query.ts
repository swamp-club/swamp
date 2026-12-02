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

export interface BehaviorTagFilter {
  readonly key: string;
  /** absent: the filter holds for any value of the key */
  readonly value?: string;
}

/** Never holds an empty term, filter value or tag key. */
export interface BehaviorQuery {
  readonly terms: readonly string[];
  readonly types: readonly string[];
  readonly tags: readonly BehaviorTagFilter[];
  readonly workspaces: readonly string[];
}

export const emptyBehaviorQuery: BehaviorQuery = {
  terms: [],
  types: [],
  tags: [],
  workspaces: [],
};

const TYPE_PREFIX = "type:";
const TAG_PREFIX = "tag:";
const WORKSPACE_PREFIX = "workspace:";
const FILTER_PREFIXES = [TYPE_PREFIX, TAG_PREFIX, WORKSPACE_PREFIX];

interface TokenChar {
  readonly ch: string;
  readonly quoted: boolean;
}

function isSpace(ch: string): boolean {
  return /\s/.test(ch);
}

// One pass over the text: the query may come from a remote client.
function scan(text: string): TokenChar[][] {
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
  return tokens;
}

function textOf(chars: readonly TokenChar[]): string {
  return chars.map((c) => c.ch).join("");
}

function hasUnquotedPrefix(chars: readonly TokenChar[], prefix: string) {
  if (chars.length < prefix.length) return false;
  for (let i = 0; i < prefix.length; i++) {
    if (chars[i].quoted || chars[i].ch !== prefix[i]) return false;
  }
  return true;
}

/** Never throws: the picker parses the query on every keystroke. */
export function parseBehaviorQuery(text: string): BehaviorQuery {
  const terms: string[] = [];
  const types: string[] = [];
  const tags: BehaviorTagFilter[] = [];
  const workspaces: string[] = [];
  for (const chars of scan(text)) {
    if (chars.length === 0) continue;
    if (hasUnquotedPrefix(chars, TYPE_PREFIX)) {
      const value = textOf(chars.slice(TYPE_PREFIX.length));
      if (value.length > 0) {
        types.push(value);
        continue;
      }
    } else if (hasUnquotedPrefix(chars, WORKSPACE_PREFIX)) {
      const value = textOf(chars.slice(WORKSPACE_PREFIX.length));
      if (value.length > 0) {
        workspaces.push(value);
        continue;
      }
    } else if (hasUnquotedPrefix(chars, TAG_PREFIX)) {
      const rest = chars.slice(TAG_PREFIX.length);
      const eq = rest.findIndex((c) => !c.quoted && c.ch === "=");
      if (eq === -1) {
        if (rest.length > 0) {
          tags.push({ key: textOf(rest) });
          continue;
        }
      } else if (eq > 0 && eq < rest.length - 1) {
        tags.push({
          key: textOf(rest.slice(0, eq)),
          value: textOf(rest.slice(eq + 1)),
        });
        continue;
      }
    }
    terms.push(textOf(chars));
  }
  return { terms, types, tags, workspaces };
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

function printTerm(term: string): string {
  return needsQuote(term) || FILTER_PREFIXES.some((p) => term.startsWith(p))
    ? quote(term)
    : term;
}

function printTagFilter(tag: BehaviorTagFilter): string {
  const key = needsQuote(tag.key) || tag.key.includes("=")
    ? quote(tag.key)
    : tag.key;
  return tag.value === undefined
    ? `${TAG_PREFIX}${key}`
    : `${TAG_PREFIX}${key}=${printValue(tag.value)}`;
}

export function printBehaviorQuery(query: BehaviorQuery): string {
  return [
    ...query.terms.map(printTerm),
    ...query.types.map((t) => `${TYPE_PREFIX}${printValue(t)}`),
    ...query.tags.map(printTagFilter),
    ...query.workspaces.map((w) => `${WORKSPACE_PREFIX}${printValue(w)}`),
  ].join(" ");
}
