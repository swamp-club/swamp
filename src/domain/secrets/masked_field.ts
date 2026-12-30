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
const MASK = "***";

/**
 * what a field shows once masked: when it held JSON text, at any level inside,
 * that the mask left unreadable, the mask alone. A bare number may become the
 * mask, which has never parsed
 */
export function maskedField(text: string, masked: string): string {
  if (masked === text) return text;
  try {
    return readsAsBefore(text, masked) ? masked : MASK;
  } catch {
    // nested too deep to check
    return MASK;
  }
}

function readsAsBefore(before: unknown, after: unknown): boolean {
  if (typeof before === "string") {
    if (before === after) return true;
    const value = jsonIn(before);
    if (value === undefined || after === MASK) return true;
    if (typeof after !== "string") return false;
    const shown = jsonIn(after) ?? jsonIn(withQuotedMasks(after));
    return shown !== undefined && readsAsBefore(value, shown);
  }
  if (before === null || typeof before !== "object") return true;
  if (after === null || typeof after !== "object") return after === MASK;
  const values = Object.values(before);
  const shown = Object.values(after);
  return Array.isArray(before) === Array.isArray(after) &&
    values.length === shown.length &&
    values.every((value, i) => readsAsBefore(value, shown[i]));
}

/** the object, array or string that text spells as JSON */
function jsonIn(text: string): unknown {
  if (!/^\s*[[{"]/.test(text)) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** quotes a number the mask replaced, whole or in part, outside any string */
function withQuotedMasks(text: string): string {
  let result = "";
  for (let i = 0; i < text.length;) {
    let end = i + 1;
    if (text[i] === '"') {
      while (end < text.length && text[end] !== '"') {
        end += text[end] === "\\" ? 2 : 1;
      }
      end++;
      result += text.slice(i, end);
    } else if (/[\s,:[\]{}]/.test(text[i])) {
      result += text[i];
    } else {
      while (end < text.length && !/[\s,:[\]{}"]/.test(text[end])) end++;
      const token = text.slice(i, end);
      result += token.includes(MASK) ? `"${MASK}"` : token;
    }
    i = end;
  }
  return result;
}
