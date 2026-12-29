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
import { ROOT } from "./arch_fitness_helpers.ts";

const BUNDLE_WRITERS = [
  "src/domain/extensions/extension_loader.ts",
  "src/serve/extension_reload.ts",
  "src/cli/datastore_expression_resolver.ts",
];

// a direct write empties the file first, and another process may import it then
Deno.test("bundle writes: the modules that write bundles do so only through writeBundleFile", async () => {
  const violations: string[] = [];
  for (const path of BUNDLE_WRITERS) {
    const code = await Deno.readTextFile(join(ROOT, path));
    if (/Deno\.(writeTextFile|writeFile|create|open)(Sync)?\(/.test(code)) {
      violations.push(`${path}: writes a file directly`);
    }
    if (!code.includes("writeBundleFile(")) {
      violations.push(`${path}: no longer writes bundles; drop it here`);
    }
  }
  assertEquals(violations, []);
});
