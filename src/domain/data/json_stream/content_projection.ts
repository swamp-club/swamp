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

import { UserError } from "../../errors.ts";
import { ResourcePath, WILDCARD } from "./resource_path.ts";

/**
 * `all` keeps the whole value; an interior node keeps only the members its
 * children name, plus every member when it has a wildcard
 */
export type ProjectionNode =
  | { readonly all: true }
  | {
    readonly all: false;
    readonly children: ReadonlyMap<string, ProjectionNode>;
    readonly wildcard?: ProjectionNode;
  };

export const KEEP_ALL: ProjectionNode = Object.freeze({ all: true });

/** a sensitive place: a dot path, or a key list for keys a dot path cannot name */
export type SensitivePlace = string | readonly (string | number)[] | {
  readonly keys: readonly (string | number)[];
};

export class ContentProjection {
  private constructor(readonly root: ProjectionNode) {}

  static everything(): ContentProjection {
    return new ContentProjection(KEEP_ALL);
  }

  static of(paths: readonly (string | ResourcePath)[]): ContentProjection {
    // untyped extension code can pass one string, which would iterate as letters
    if (!Array.isArray(paths)) {
      throw new UserError(
        `paths must be a list of resource paths such as ["status.phase"], not ${
          describeValue(paths)
        }`,
      );
    }
    if (paths.length === 0) {
      throw new UserError("A projection needs at least one path");
    }
    let root: ProjectionNode = { all: false, children: new Map() };
    for (const entry of paths) {
      if (typeof entry !== "string" && !(entry instanceof ResourcePath)) {
        throw new UserError(
          `Each resource path must be a string, not ${describeValue(entry)}`,
        );
      }
      const parsed = typeof entry === "string"
        ? ResourcePath.parse(entry)
        : entry;
      root = mergeNodes(root, nodeFor(parsed.memberKeys(), 0));
    }
    return new ContentProjection(root);
  }

  get keepsEverything(): boolean {
    return this.root.all;
  }

  /**
   * a vaulted place is stored as reference text, so a path reaching into it
   * cannot be pruned before the vault restores it: the whole place is kept;
   * "*" makes every top-level key a place
   */
  widenFor(places: readonly SensitivePlace[] | "*"): ContentProjection {
    let root = this.root;
    if (places === "*") {
      if (root.all) return this;
      const children = new Map<string, ProjectionNode>();
      for (const key of root.children.keys()) children.set(key, KEEP_ALL);
      return new ContentProjection({
        all: false,
        children,
        ...(root.wildcard ? { wildcard: KEEP_ALL } : {}),
      });
    }
    for (const place of places) {
      root = widenNode(root, placeKeys(place), 0);
    }
    return root === this.root ? this : new ContentProjection(root);
  }
}

function describeValue(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "an array";
  return `a ${typeof value}`;
}

export function placeKeys(place: SensitivePlace): string[] {
  if (typeof place === "string") return place.split(".");
  const keys = Array.isArray(place)
    ? place as readonly (string | number)[]
    : (place as { keys: readonly (string | number)[] }).keys;
  return keys.map(String);
}

export function childNode(
  node: ProjectionNode,
  key: string,
): ProjectionNode | undefined {
  if (node.all) return KEEP_ALL;
  return mergeOptional(node.children.get(key), node.wildcard);
}

function nodeFor(
  keys: readonly (string | typeof WILDCARD)[],
  i: number,
): ProjectionNode {
  if (i === keys.length) return KEEP_ALL;
  const key = keys[i];
  const child = nodeFor(keys, i + 1);
  return key === WILDCARD
    ? { all: false, children: new Map(), wildcard: child }
    : { all: false, children: new Map([[key, child]]) };
}

function mergeOptional(
  a: ProjectionNode | undefined,
  b: ProjectionNode | undefined,
): ProjectionNode | undefined {
  if (a === undefined) return b;
  if (b === undefined) return a;
  return mergeNodes(a, b);
}

function mergeNodes(a: ProjectionNode, b: ProjectionNode): ProjectionNode {
  if (a.all) return a;
  if (b.all) return b;
  const children = new Map(a.children);
  for (const [key, child] of b.children) {
    const existing = children.get(key);
    children.set(key, existing ? mergeNodes(existing, child) : child);
  }
  const wildcard = mergeOptional(a.wildcard, b.wildcard);
  return { all: false, children, ...(wildcard ? { wildcard } : {}) };
}

function widenNode(
  node: ProjectionNode,
  keys: readonly string[],
  i: number,
): ProjectionNode {
  if (node.all) return node;
  if (i === keys.length) return KEEP_ALL;
  const key = keys[i];
  const merged = childNode(node, key);
  if (merged === undefined) return node;
  const widened = widenNode(merged, keys, i + 1);
  if (widened === merged) return node;
  const children = new Map(node.children);
  children.set(key, widened);
  return {
    all: false,
    children,
    ...(node.wildcard ? { wildcard: node.wildcard } : {}),
  };
}

/**
 * the reference semantics the streaming projector matches: an interior node
 * keeps a container's named members and drops a scalar; array elements it does
 * not keep are holes, so kept elements keep their indexes
 */
export function pruneValue(value: unknown, node: ProjectionNode): unknown {
  if (node.all) return value;
  if (Array.isArray(value)) {
    const out: unknown[] = [];
    value.forEach((element, index) => {
      const child = childNode(node, String(index));
      if (child === undefined) return;
      const pruned = pruneValue(element, child);
      if (pruned !== undefined) out[index] = pruned;
    });
    return out;
  }
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, member] of Object.entries(value)) {
      const child = childNode(node, key);
      if (child === undefined) continue;
      const pruned = pruneValue(member, child);
      if (pruned !== undefined) defineMember(out, key, pruned);
    }
    return out;
  }
  return undefined;
}

/** as JSON.parse does, so a `__proto__` key stays an own member */
export function defineMember(
  target: Record<string, unknown>,
  key: string,
  value: unknown,
): void {
  if (key === "__proto__") {
    Object.defineProperty(target, key, {
      value,
      writable: true,
      enumerable: true,
      configurable: true,
    });
  } else {
    target[key] = value;
  }
}
