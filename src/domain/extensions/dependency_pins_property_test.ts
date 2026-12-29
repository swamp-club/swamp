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

import { assert } from "@std/assert";
import fc from "fast-check";
import { CalVer } from "../models/calver.ts";
import { PinIndex } from "./dependency_pins.ts";

const version = fc
  .tuple(
    fc.integer({ min: 2020, max: 2030 }),
    fc.integer({ min: 1, max: 12 }),
    fc.integer({ min: 1, max: 28 }),
    fc.integer({ min: 1, max: 9 }),
  )
  .map(([y, m, d, n]) =>
    `${y}.${String(m).padStart(2, "0")}.${String(d).padStart(2, "0")}.${n}`
  );
const pinner = fc.constantFrom("@ns/a", "@ns/b", "@ns/c");

Deno.test("PinIndex.decide: moves only up, only to a pinned version, and holds on conflicting pins", () => {
  fc.assert(
    fc.property(
      version,
      fc.array(fc.tuple(pinner, version), { maxLength: 4 }),
      (installed, declared) => {
        const pins = new PinIndex();
        const byPinner = new Map<string, string>();
        for (const [by, v] of declared) byPinner.set(by, v);
        for (const [by, v] of byPinner) {
          pins.replace(by, [{ name: "@ns/d", version: v }]);
        }
        const decision = pins.decide("@ns/d", installed);
        const versions = new Set(byPinner.values());
        if (versions.size === 0) return decision.kind === "free";
        if (versions.size > 1) return decision.kind === "hold";
        if (decision.kind !== "move") return decision.kind === "hold";
        assert(versions.has(decision.version));
        return CalVer.compare(
          CalVer.create(installed),
          CalVer.create(decision.version),
        ) < 0;
      },
    ),
  );
});
