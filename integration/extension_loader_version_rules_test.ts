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
import { join } from "@std/path";
import {
  constructorArgs,
  productionSourceFiles,
  repoRelative,
} from "./arch_fitness_helpers.ts";

const SRC = join(import.meta.dirname!, "..", "src");

// a loader built without the running version never refuses a pulled extension
// that needs a newer swamp
Deno.test("ExtensionLoader: every production construction passes the running swamp VERSION", async () => {
  const violations: string[] = [];
  for await (const path of productionSourceFiles(SRC)) {
    const code = await Deno.readTextFile(path);
    for (const args of constructorArgs(code, "ExtensionLoader")) {
      if (args[7] !== "VERSION") {
        violations.push(
          `${repoRelative(path)}: new ExtensionLoader(${args.join(", ")})`,
        );
      }
    }
  }
  assertEquals(violations, []);
});
