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
import { maxOf } from "../array_extrema.ts";
import type { SecretRedactor } from "../secrets/secret_redactor.ts";

const MASK = '"***"';
const NOT_LAYOUT = /[^ \t\r\n]/g;
const SCALAR_END = /[ \t\r\n"{}[\],:]/g;

/** a value or key that may still hold a secret, as records leave it */
interface Kept {
  readonly start: number;
  readonly end: number;
}

/**
 * masks JSON text as a record's fields are masked, changing only the values
 * that hold a secret, so it stays JSON. Undefined when text is not an object or
 * array
 */
export function maskedJsonText(
  text: string,
  redactor: SecretRedactor,
): string | undefined {
  const mark = text.startsWith("\ufeff") ? 1 : 0;
  if (!/^\s*[[{]/.test(text.slice(mark, mark + 1024))) return undefined;
  try {
    JSON.parse(text.slice(mark));
  } catch {
    return undefined;
  }
  const secretContainers = containersIn(redactor.storedValues);
  const containers = secretContainers.size > 0;
  // an escape in JSON text is at most 6 characters for one
  const longest = 6 *
    (maxOf([...secretContainers].map(({ length }) => length)) ?? 0);
  const parts: string[] = [text.slice(0, mark)];
  const kept: Kept[] = [];
  /** where the output of each open object or array starts */
  const open: { part: number; from: number; kept: number; read: number }[] = [];
  let read = 0;
  let length = mark;
  let from = mark;
  const add = (part: string) => {
    parts.push(part);
    length += part.length;
  };
  for (
    let at = firstOf(NOT_LAYOUT, text, mark);
    at < text.length;
    at = firstOf(NOT_LAYOUT, text, from)
  ) {
    const end = endOfToken(text, at);
    const token = text.slice(at, end);
    if (at > from) add(text.slice(from, at));
    from = end;
    read += token.length;
    if (containers && (token === "{" || token === "[")) {
      open.push({
        part: parts.length,
        from: at,
        kept: kept.length,
        read: read - 1,
      });
    }
    if (token[0] === '"') add(maskedString(token, redactor));
    else if (/^[-\dtfn]/.test(token)) {
      if (isSecretScalar(token, redactor)) add(MASK);
      else {
        kept.push({ start: length, end: length + token.length });
        add(token);
      }
    } else add(token);
    if (containers && (token === "}" || token === "]")) {
      const opened = open.pop()!;
      if (read - opened.read > longest) continue;
      const value = JSON.stringify(JSON.parse(text.slice(opened.from, end)));
      if (!secretContainers.has(value)) continue;
      for (const part of parts.splice(opened.part)) length -= part.length;
      kept.length = opened.kept;
      add(MASK);
    }
  }
  add(text.slice(from));
  const masked = parts.join("");
  // a secret over several values is hidden first, whatever becomes of the JSON
  return redactor.storedMatchesIn(masked).every(({ start, end }) =>
      liesIn(kept, start, end)
    )
    ? masked
    : redactor.redactStored(masked);
}

/** no pattern spans a token, as one of many megabytes overflows its stack */
function endOfToken(text: string, at: number): number {
  if ("{}[],:".includes(text[at])) return at + 1;
  if (text[at] !== '"') return firstOf(SCALAR_END, text, at);
  for (let end = text.indexOf('"', at + 1);; end = text.indexOf('"', end + 1)) {
    let escapes = end;
    while (text[escapes - 1] === "\\") escapes--;
    if ((end - escapes) % 2 === 0) return end + 1;
  }
}

/** the end when nothing matches */
function firstOf(pattern: RegExp, text: string, from: number): number {
  pattern.lastIndex = from;
  return pattern.exec(text)?.index ?? text.length;
}

/** the secrets that are an object or array themselves, without their layout */
function containersIn(secrets: readonly string[]): Set<string> {
  const found = new Set<string>();
  for (const secret of secrets) {
    if (!/^\s*[[{]/.test(secret)) continue;
    try {
      found.add(JSON.stringify(JSON.parse(secret)));
    } catch {
      // not JSON, so it is matched as text
    }
  }
  return found;
}

function maskedString(token: string, redactor: SecretRedactor): string {
  const value: string = JSON.parse(token);
  const masked = redactor.redactStoredField(value);
  return masked === value ? token : JSON.stringify(masked);
}

function isSecretScalar(token: string, redactor: SecretRedactor): boolean {
  return redactor.isStoredSecret(token) ||
    redactor.isStoredSecret(JSON.stringify(JSON.parse(token)));
}

/** kept is in order, so the last that starts at or before start decides */
function liesIn(kept: readonly Kept[], start: number, end: number): boolean {
  let low = 0;
  let high = kept.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (kept[middle].start <= start) low = middle + 1;
    else high = middle;
  }
  return low > 0 && end <= kept[low - 1].end;
}
