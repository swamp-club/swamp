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

function reachable(
  from: string,
  names: ReadonlySet<string>,
  dependencies: ReadonlyMap<string, readonly string[]>,
): Set<string> {
  const reached = new Set<string>();
  const pending = [from];
  while (pending.length > 0) {
    for (const name of dependencies.get(pending.pop()!) ?? []) {
      if (!names.has(name) || reached.has(name)) continue;
      reached.add(name);
      pending.push(name);
    }
  }
  return reached;
}

/** dependencies first, then by name, as are the members of a cycle */
export function extensionOrder(
  names: Iterable<string>,
  dependencies: ReadonlyMap<string, readonly string[]>,
): string[] {
  const remaining = new Set([...names].sort());
  const reach = new Map(
    [...remaining].map((name) => [
      name,
      reachable(name, new Set(remaining), dependencies),
    ]),
  );
  // what depends on a cycle waits for all of it, since no member reaches it back
  const isReady = (name: string) =>
    [...reach.get(name)!].every((dependency) =>
      !remaining.has(dependency) || reach.get(dependency)!.has(name)
    );
  const order: string[] = [];
  while (remaining.size > 0) {
    const next = [...remaining].find(isReady)!;
    remaining.delete(next);
    order.push(next);
  }
  return order;
}
