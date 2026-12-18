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
import { fromFileUrl, join } from "@std/path";
import { productionSourceFiles, repoRelative } from "./arch_fitness_helpers.ts";

const SRC = join(fromFileUrl(new URL("..", import.meta.url)), "src");

Deno.test("extension install policy: no production install context hard-codes a null policy", async () => {
  const offenders: string[] = [];
  for await (const file of productionSourceFiles(SRC)) {
    const source = await Deno.readTextFile(file);
    if (/installPolicy:\s*null\b/.test(source)) {
      offenders.push(repoRelative(file));
    }
  }
  assertEquals(
    offenders,
    [],
    "An install context must take its policy from resolveExtensionInstallPolicy (or a context that did), so the repository's extensionInstallPolicy applies to every install route.",
  );
});
