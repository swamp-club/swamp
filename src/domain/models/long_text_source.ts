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

export const LONG_TEXT_SOURCE: unique symbol = Symbol("swamp.longTextSource");
const STREAMS_LONG_TEXT = Symbol("swamp.streamsLongText");

/** a text too long to hold as one string, read a slice at a time */
export interface LongTextSource {
  readonly [LONG_TEXT_SOURCE]: true;
  /** the bytes it holds, before decoding */
  readonly byteLength: number;
  /** the length of the text in UTF-16 units */
  readonly units: number;
  /** slices of at most `units` UTF-16 units, never splitting a surrogate pair */
  textSlices(units: number): Generator<string>;
}

export function isLongTextSource(value: unknown): value is LongTextSource {
  return typeof value === "object" && value !== null &&
    (value as { [LONG_TEXT_SOURCE]?: unknown })[LONG_TEXT_SOURCE] === true;
}

const READ_SLICE_UNITS = 1024 * 1024;

/** the whole text as one string, as an output small enough is held today */
export function readLongText(source: LongTextSource): string {
  const slices: string[] = [];
  for (const slice of source.textSlices(READ_SLICE_UNITS)) slices.push(slice);
  return slices.join("");
}

/** the error a source raises when anything but swamp's own walk serializes it */
export function longTextSerializationError(): Error {
  return new Error(
    "Cannot serialize a long output held on disk with JSON.stringify: read it into a string first, or write it with writeResource.",
  );
}

type ResourceWriteFunction = (...args: never[]) => unknown;

/** on the function, not the context: a wrapper that does not carry it cannot stream */
export function markStreamsLongText<F extends ResourceWriteFunction>(
  writeResource: F,
): F {
  Object.defineProperty(writeResource, STREAMS_LONG_TEXT, { value: true });
  return writeResource;
}

export function streamsLongText(writeResource: unknown): boolean {
  return typeof writeResource === "function" &&
    (writeResource as { [STREAMS_LONG_TEXT]?: unknown })[STREAMS_LONG_TEXT] ===
      true;
}

/** the wrapper streams only if what it wraps does */
export function carryLongTextStreaming<F extends ResourceWriteFunction>(
  from: unknown,
  wrapper: F,
): F {
  return streamsLongText(from) ? markStreamsLongText(wrapper) : wrapper;
}

/**
 * copies only the plain objects and arrays on a path to a source, so `value`
 * comes back as is when it holds none; an explicit stack, so depth is no limit
 */
export function replaceLongTextSources(
  value: unknown,
  replace: (source: LongTextSource, atTopLevel: boolean) => unknown,
): unknown {
  if (isLongTextSource(value)) return replace(value, false);
  // every write passes here, so the common case records nothing
  if (!isWalkable(value) || !holdsLongTextSource(value)) return value;
  interface Edge {
    parent: object;
    key: string | number;
    child: unknown;
  }
  const edges: Edge[] = [];
  const parentsOf = new Map<object, object[]>();
  const holdsSource = new Set<object>();
  const visited = new Set<object>([value]);
  const pending: object[] = [value];
  while (pending.length > 0) {
    const node = pending.pop()!;
    for (const [key, child] of entriesOf(node)) {
      if (isLongTextSource(child)) {
        edges.push({ parent: node, key, child });
        holdsSource.add(node);
        continue;
      }
      if (!isWalkable(child)) continue;
      edges.push({ parent: node, key, child });
      const parents = parentsOf.get(child);
      if (parents) parents.push(node);
      else parentsOf.set(child, [node]);
      if (!visited.has(child)) {
        visited.add(child);
        pending.push(child);
      }
    }
  }
  if (holdsSource.size === 0) return value;
  // every container on a path from the root to a source is copied
  const copied = new Set<object>();
  const toMark = [...holdsSource];
  while (toMark.length > 0) {
    const node = toMark.pop()!;
    if (copied.has(node)) continue;
    copied.add(node);
    for (const parent of parentsOf.get(node) ?? []) toMark.push(parent);
  }
  const copies = new Map<object, Record<string | number, unknown>>();
  for (const node of copied) copies.set(node, shallowCopy(node));
  for (const { parent, key, child } of edges) {
    const copy = copies.get(parent);
    if (copy === undefined) continue;
    const replaced = isLongTextSource(child)
      ? replace(child, parent === value)
      : copies.get(child as object) ?? child;
    defineOwn(copy, key, replaced);
  }
  return copies.get(value) ?? value;
}

function holdsLongTextSource(value: unknown): boolean {
  if (!isWalkable(value)) return false;
  const visited = new Set<object>([value]);
  const pending: object[] = [value];
  while (pending.length > 0) {
    for (const [, child] of entriesOf(pending.pop()!)) {
      if (isLongTextSource(child)) return true;
      if (isWalkable(child) && !visited.has(child)) {
        visited.add(child);
        pending.push(child);
      }
    }
  }
  return false;
}

// read through descriptors, so a getter runs only when the engine calls it
function isWalkable(value: unknown): value is object {
  if (typeof value !== "object" || value === null) return false;
  const proto = Object.getPrototypeOf(value);
  const plain = Array.isArray(value)
    ? proto === Array.prototype
    : proto === Object.prototype || proto === null;
  return plain &&
    Object.getOwnPropertyDescriptor(value, "toJSON") === undefined;
}

function entriesOf(node: object): [string | number, unknown][] {
  const entries: [string | number, unknown][] = [];
  const keys: (string | number)[] = Array.isArray(node)
    ? Array.from({ length: node.length }, (_, i) => i)
    : Object.keys(node);
  for (const key of keys) {
    const descriptor = Object.getOwnPropertyDescriptor(node, key);
    if (descriptor !== undefined && "value" in descriptor) {
      entries.push([key, descriptor.value]);
    }
  }
  return entries;
}

function shallowCopy(node: object): Record<string | number, unknown> {
  const copy: Record<string | number, unknown> = Array.isArray(node)
    ? new Array(node.length) as unknown as Record<number, unknown>
    : Object.getPrototypeOf(node) === null
    ? Object.create(null)
    : {};
  const keys = Array.isArray(node)
    ? Array.from({ length: node.length }, (_, i) => String(i))
    : Object.keys(node);
  for (const key of keys) {
    const descriptor = Object.getOwnPropertyDescriptor(node, key);
    // configurable, so a frozen original's key can still take its replacement
    if (descriptor !== undefined) {
      Object.defineProperty(copy, key, { ...descriptor, configurable: true });
    }
  }
  return copy;
}

// an own key, so a key named __proto__ stays data
function defineOwn(
  target: Record<string | number, unknown>,
  key: string | number,
  value: unknown,
): void {
  Object.defineProperty(target, key, {
    value,
    writable: true,
    enumerable: true,
    configurable: true,
  });
}
