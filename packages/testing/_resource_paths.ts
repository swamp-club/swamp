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

// The published package cannot import swamp's source, so this mirrors
// ResourcePath and pruneValue; a contract test in src keeps the two agreeing.

const WILDCARD: unique symbol = Symbol("wildcard");
type PathKey = string | typeof WILDCARD;

type Node = { all: true } | {
  all: false;
  children: Map<string, Node>;
  wildcard?: Node;
};

const ALL: Node = { all: true };

/** parses `a.b[0][*]["quoted.key"]` into member keys, with a marker for `[*]` */
export function parseResourcePath(text: string): PathKey[] {
  if (typeof text !== "string") {
    throw new Error(`A resource path must be a string, not a ${typeof text}`);
  }
  if (text.length === 0) {
    throw new Error("A resource path cannot be empty");
  }
  const keys: PathKey[] = [];
  let i = 0;
  const fail = (reason: string): never => {
    throw new Error(
      `Invalid resource path ${JSON.stringify(text)} at ${i}: ${reason}`,
    );
  };
  const bare = () => {
    const start = i;
    while (i < text.length && !/[.[\]"\s]/.test(text[i])) i++;
    if (i === start) fail("expected a key");
    keys.push(text.slice(start, i));
  };
  if (text[0] !== "[") bare();
  while (i < text.length) {
    if (text[i] === ".") {
      i++;
      bare();
    } else if (text[i] === "[") {
      i++;
      if (text[i] === "*") {
        i++;
        keys.push(WILDCARD);
      } else if (text[i] === '"') {
        const start = i++;
        while (i < text.length && text[i] !== '"') {
          i += text[i] === "\\" ? 2 : 1;
        }
        if (i >= text.length) fail("unterminated quoted key");
        i++;
        try {
          keys.push(JSON.parse(text.slice(start, i)) as string);
        } catch {
          fail("quoted key is not a valid JSON string");
        }
      } else {
        const match = /^(0|[1-9][0-9]*)/.exec(text.slice(i));
        if (!match) fail("expected an index, * or a quoted key");
        if (!Number.isSafeInteger(Number(match![0]))) {
          fail("index is too large");
        }
        keys.push(String(Number(match![0])));
        i += match![0].length;
        if (/[0-9]/.test(text[i] ?? "")) fail("an index has no leading zeros");
      }
      if (text[i] !== "]") fail("expected ]");
      i++;
    } else {
      fail(`unexpected ${JSON.stringify(text[i])}`);
    }
  }
  return keys;
}

export function isWildcard(key: PathKey): key is typeof WILDCARD {
  return key === WILDCARD;
}

function insert(node: Node, keys: PathKey[], i: number): Node {
  if (node.all) return node;
  if (i === keys.length) return ALL;
  const key = keys[i];
  if (key === WILDCARD) {
    node.wildcard = insert(
      node.wildcard ?? { all: false, children: new Map() },
      keys,
      i + 1,
    );
  } else {
    node.children.set(
      key,
      insert(
        node.children.get(key) ?? { all: false, children: new Map() },
        keys,
        i + 1,
      ),
    );
  }
  return node;
}

function child(node: Node, key: string): Node | undefined {
  if (node.all) return ALL;
  const own = node.children.get(key);
  const wild = node.wildcard;
  if (!own) return wild;
  if (!wild) return own;
  return merge(own, wild);
}

function merge(a: Node, b: Node): Node {
  if (a.all || b.all) return ALL;
  const out: Node = { all: false, children: new Map(a.children) };
  for (const [k, v] of b.children) {
    const existing = out.children.get(k);
    out.children.set(k, existing ? merge(existing, v) : v);
  }
  const wildcard = a.wildcard && b.wildcard
    ? merge(a.wildcard, b.wildcard)
    : a.wildcard ?? b.wildcard;
  if (wildcard) out.wildcard = wildcard;
  return out;
}

function prune(value: unknown, node: Node): unknown {
  if (node.all) return value;
  if (Array.isArray(value)) {
    const out: unknown[] = [];
    value.forEach((element, index) => {
      const next = child(node, String(index));
      if (!next) return;
      const pruned = prune(element, next);
      if (pruned !== undefined) out[index] = pruned;
    });
    return out;
  }
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, member] of Object.entries(value)) {
      const next = child(node, key);
      if (!next) continue;
      const pruned = prune(member, next);
      if (pruned === undefined) continue;
      Object.defineProperty(out, key, {
        value: pruned,
        writable: true,
        enumerable: true,
        configurable: true,
      });
    }
    return out;
  }
  return undefined;
}

/** keeps only the places the paths name; unkept array elements are holes */
export function pruneToPaths(
  value: unknown,
  paths: readonly string[],
): unknown {
  if (!Array.isArray(paths)) {
    throw new Error(
      `paths must be a list of resource paths such as ["status.phase"], not ${
        paths === null ? "null" : `a ${typeof paths}`
      }`,
    );
  }
  if (paths.length === 0) {
    throw new Error("A projection needs at least one path");
  }
  let root: Node = { all: false, children: new Map() };
  for (const path of paths) {
    if (typeof path !== "string") {
      throw new Error(
        `Each resource path must be a string, not ${
          path === null
            ? "null"
            : Array.isArray(path)
            ? "an array"
            : `a ${typeof path}`
        }`,
      );
    }
    root = insert(root, parseResourcePath(path), 0);
  }
  return prune(value, root);
}

/** the array at path, undefined when the value does not hold the path */
export function arrayAtPath(
  value: unknown,
  path: string,
): unknown[] | undefined {
  const keys = parseResourcePath(path);
  if (keys.some(isWildcard)) {
    throw new Error(
      `Cannot iterate ${path}: an iteration path names one array, without [*]`,
    );
  }
  let current = value;
  for (const key of keys as string[]) {
    if (current === null || typeof current !== "object") return undefined;
    if (!Object.hasOwn(current, key)) return undefined;
    current = (current as Record<string, unknown>)[key];
  }
  if (current === undefined) return undefined;
  if (!Array.isArray(current)) {
    throw new Error(`Cannot iterate ${path}: it is not an array`);
  }
  return current;
}
