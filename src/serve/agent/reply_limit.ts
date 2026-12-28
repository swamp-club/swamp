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

const encoder = new TextEncoder();

/** which end of a cut list or text is kept: a log's news is at its end */
export type KeptEnd = "start" | "end";

export function jsonBytes(value: unknown): number {
  return encoder.encode(JSON.stringify(value) ?? "").length;
}

/**
 * the value cut to at most maxBytes of JSON: whole list entries go first, a
 * long text is shortened, and small fields beside a large one are kept.
 * Undefined when nothing of it fits
 */
export function fitJson(
  value: unknown,
  maxBytes: number,
  keep: KeptEnd,
): unknown {
  if (value === undefined) return undefined;
  if (jsonBytes(value) <= maxBytes) return value;
  if (typeof value === "string") return fitText(value, maxBytes, keep);
  if (Array.isArray(value)) return fitList(value, maxBytes, keep);
  if (value !== null && typeof value === "object") {
    return fitRecord(value as Record<string, unknown>, maxBytes, keep);
  }
  return undefined;
}

function fitText(
  text: string,
  maxBytes: number,
  keep: KeptEnd,
): string | undefined {
  const cut = (length: number): string =>
    (keep === "end" ? text.slice(text.length - length) : text.slice(0, length))
      // half of a pair cut in two is not a character
      .replace(/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/, "");
  let low = 0;
  let high = Math.min(text.length, maxBytes);
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (jsonBytes(cut(middle)) <= maxBytes) low = middle;
    else high = middle - 1;
  }
  return low === 0 ? undefined : cut(low);
}

function fitList(
  list: readonly unknown[],
  maxBytes: number,
  keep: KeptEnd,
): unknown[] | undefined {
  const entries = keep === "end" ? [...list].reverse() : list;
  const kept: unknown[] = [];
  let left = maxBytes - 2;
  if (left < 0) return undefined;
  for (const entry of entries) {
    const size = jsonBytes(entry ?? null) + (kept.length === 0 ? 0 : 1);
    if (size > left) {
      const part = kept.length === 0 ? fitJson(entry, left, keep) : undefined;
      if (part !== undefined) kept.push(part);
      break;
    }
    kept.push(entry);
    left -= size;
  }
  return keep === "end" ? kept.reverse() : kept;
}

function fitRecord(
  record: Record<string, unknown>,
  maxBytes: number,
  keep: KeptEnd,
): Record<string, unknown> | undefined {
  let left = maxBytes - 2;
  if (left < 0) return undefined;
  const bySize = Object.entries(record)
    .filter(([, value]) => value !== undefined)
    .map(([key, value]) => ({
      key,
      value,
      name: jsonBytes(key) + 2,
      size: jsonBytes(value),
    }))
    .sort((a, b) => a.size - b.size);
  const kept = new Map<string, unknown>();
  bySize.forEach(({ key, value, name }, index) => {
    // what the smaller fields left over is shared among the larger ones
    const share = Math.floor(left / (bySize.length - index)) - name;
    const part = share > 0 ? fitJson(value, share, keep) : undefined;
    if (part === undefined) return;
    kept.set(key, part);
    left -= name + jsonBytes(part);
  });
  return Object.fromEntries(
    Object.keys(record).filter((key) => kept.has(key))
      .map((key) => [key, kept.get(key)]),
  );
}
