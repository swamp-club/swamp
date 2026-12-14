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
import {
  productionSourceFiles,
  repoRelative,
  SRC_DIR,
} from "./arch_fitness_helpers.ts";
import { LIFECYCLE_TRIGGERS_GATE_VARIABLE } from "../src/domain/models/lifecycle_triggers_gate.ts";

Deno.test("lifecycle triggers gate: the gate module is the only source file that names the variable", async () => {
  const naming: string[] = [];
  for await (const file of productionSourceFiles(SRC_DIR)) {
    if (
      (await Deno.readTextFile(file)).includes(
        LIFECYCLE_TRIGGERS_GATE_VARIABLE,
      )
    ) {
      naming.push(repoRelative(file));
    }
  }
  assertEquals(naming, ["src/domain/models/lifecycle_triggers_gate.ts"]);
});
