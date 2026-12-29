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

import { assertEquals } from "@std/assert";
import fc from "fast-check";
import {
  classifyHeapPressure,
  type HeapPressureLevel,
  oldGenerationLimitBytes,
} from "./heap_pressure.ts";

const MIB = 1024 * 1024;

Deno.test("oldGenerationLimitBytes: takes the young generation off the limit", () => {
  assertEquals(oldGenerationLimitBytes(4192 * MIB), 4096 * MIB);
});

Deno.test("oldGenerationLimitBytes: never goes below half of a small limit", () => {
  assertEquals(oldGenerationLimitBytes(100 * MIB), 50 * MIB);
});

Deno.test("classifyHeapPressure: each level starts at its fraction", () => {
  const at = (used: number) => classifyHeapPressure(used, 100);
  assertEquals([74, 75, 84, 85, 91, 92, 120].map(at), [
    "normal",
    "warning",
    "warning",
    "critical",
    "critical",
    "urgent",
    "urgent",
  ]);
});

Deno.test("classifyHeapPressure: more heap never lowers the level", () => {
  const order: HeapPressureLevel[] = [
    "normal",
    "warning",
    "critical",
    "urgent",
  ];
  fc.assert(
    fc.property(
      fc.nat(),
      fc.nat(),
      fc.integer({ min: 1 }),
      (a, b, limit) => {
        const rank = (n: number) =>
          order.indexOf(classifyHeapPressure(n, limit));
        return rank(Math.min(a, b)) <= rank(Math.max(a, b));
      },
    ),
  );
});
