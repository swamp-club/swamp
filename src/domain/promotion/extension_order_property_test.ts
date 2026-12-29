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

import { assert, assertEquals } from "@std/assert";
import fc from "fast-check";
import { extensionOrder } from "./extension_order.ts";

const NAMES = ["a", "b", "c", "d", "e", "f"];
const arbNames = fc.uniqueArray(fc.constantFrom(...NAMES));
const arbDependencies = fc.dictionary(
  fc.constantFrom(...NAMES),
  fc.uniqueArray(fc.constantFrom(...NAMES), { maxLength: 3 }),
).map((edges) => new Map(Object.entries(edges)));

function reaches(
  from: string,
  to: string,
  names: readonly string[],
  dependencies: ReadonlyMap<string, readonly string[]>,
): boolean {
  let reached = new Set([from]);
  for (let i = 0; i < names.length; i++) {
    reached = new Set([
      ...reached,
      ...[...reached].flatMap((name) => dependencies.get(name) ?? [])
        .filter((name) => names.includes(name)),
    ]);
  }
  return reached.has(to);
}

Deno.test("extensionOrder property: a dependency precedes its dependent unless they form a cycle, whose members are by name", () => {
  fc.assert(fc.property(arbNames, arbDependencies, (names, dependencies) => {
    const order = extensionOrder(names, dependencies);
    assertEquals([...order].sort(), [...names].sort());
    for (const a of names) {
      for (const b of names) {
        if (a === b || !reaches(a, b, names, dependencies)) continue;
        const first = order.indexOf(a) < order.indexOf(b) ? a : b;
        const inCycle = reaches(b, a, names, dependencies);
        assert(first === (inCycle ? [a, b].sort()[0] : b), `${a} and ${b}`);
      }
    }
  }));
});

Deno.test("extensionOrder property: does not depend on the order it is given", () => {
  fc.assert(fc.property(arbNames, arbDependencies, (names, dependencies) => {
    assertEquals(
      extensionOrder([...names].reverse(), dependencies),
      extensionOrder(names, dependencies),
    );
  }));
});
