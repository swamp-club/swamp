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
  parseSupervisorSpec,
  renderSupervisorSpec,
  type SupervisorSpec,
} from "./windows_supervisor_spec.ts";

const nonEmpty = fc.string({ minLength: 1 });

const specArbitrary: fc.Arbitrary<SupervisorSpec> = fc.record({
  version: fc.constant(1 as const),
  binaryPath: nonEmpty,
  args: fc.array(fc.string()),
  env: fc.dictionary(
    fc.string().filter((key) => key !== "__proto__"),
    fc.string(),
  ),
  workingDirectory: nonEmpty,
  logPath: nonEmpty,
  restart: fc.constantFrom("always" as const, "on-failure" as const),
  restartDelaySeconds: fc.integer({ min: 0, max: 3600 }),
  stopTimeoutSeconds: fc.integer({ min: 0, max: 86400 }),
});

Deno.test("parseSupervisorSpec: any valid spec survives a render and parse unchanged", () => {
  fc.assert(
    fc.property(specArbitrary, (spec) => {
      assertEquals(
        parseSupervisorSpec(renderSupervisorSpec(spec), "spec.json"),
        spec,
      );
    }),
  );
});
