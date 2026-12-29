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
  productionSourceFiles,
  repoRelative,
  SRC_DIR,
} from "./arch_fitness_helpers.ts";

const LOADER = "src/domain/extensions/bundle_module.ts";

Deno.test("bundle modules: only the bundle loader builds a vm module, and it never passes a function for dynamic imports", async () => {
  const builders: string[] = [];
  const hooks: string[] = [];
  for await (const path of productionSourceFiles(SRC_DIR)) {
    const code = await Deno.readTextFile(path);
    if (/new SourceTextModule\(/.test(code)) builders.push(repoRelative(path));
    for (
      const [, value] of code.matchAll(/importModuleDynamically\s*[:(]([^,]*)/g)
    ) {
      hooks.push(value.replace(/\s+/g, ""));
    }
  }
  assertEquals(builders, [LOADER]);
  assertEquals(hooks, [
    "constants.USE_MAIN_CONTEXT_DEFAULT_LOADERasunknownasundefined",
  ]);
});

Deno.test("bundle modules: ExtensionLoader imports nothing itself but a data URL", async () => {
  const code = await Deno.readTextFile(
    join(SRC_DIR, "domain", "extensions", "extension_loader.ts"),
  );
  const imports = [...code.matchAll(/\bawait import\(([^)]*)\)/g)].map((m) =>
    m[1].trim()
  );
  assertEquals(imports, ["importUrl"]);
});

Deno.test("bundle modules: serve asks for replaced versions to be freed before anything else", async () => {
  const code = await Deno.readTextFile(
    join(SRC_DIR, "cli", "commands", "serve.ts"),
  );
  assertEquals(
    /\.action\(\s*async function\s*\([^)]*\)\s*\{\s*releaseReplacedBundles\(\);/
      .test(code),
    true,
  );
});
