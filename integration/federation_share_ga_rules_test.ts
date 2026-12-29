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
import { walk } from "@std/fs";
import { fromFileUrl, join } from "@std/path";
import { repoRelative, ROOT } from "./arch_fitness_helpers.ts";

const RETIRED_VARIABLE = "SWAMP_EXPERIMENTAL_FEDERATION_SHARE";
const SELF = fromFileUrl(import.meta.url);

Deno.test("federation shares: no file under src/ or integration/, tests included, names the retired share gate", async () => {
  const naming: string[] = [];
  let testFiles = 0;
  for (const dir of ["src", "integration"]) {
    for await (
      const entry of walk(join(ROOT, dir), {
        exts: [".ts", ".tsx"],
        includeDirs: false,
        skip: [/[\\/]node_modules[\\/]/],
      })
    ) {
      if (entry.path === SELF) continue;
      if (/_test\.tsx?$/.test(entry.name)) testFiles++;
      if ((await Deno.readTextFile(entry.path)).includes(RETIRED_VARIABLE)) {
        naming.push(repoRelative(entry.path));
      }
    }
  }
  assert(testFiles > 0, "the walk reads test files");
  assertEquals(naming, []);
});
