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
  isCommentLine,
  productionSourceFiles,
  repoRelative,
  SRC_DIR,
} from "./arch_fitness_helpers.ts";

const COMMANDS_DIR = join(SRC_DIR, "cli", "commands");

function calls(source: string, name: string): boolean {
  return source.split("\n").some((line) =>
    !isCommentLine(line) && line.includes(`${name}(`)
  );
}

// startup reads the marker to hide its notices before the command runs; a
// command that falls back to JSON without it leaks them onto stderr
Deno.test("stdin JSON fallback rule: every command that calls searchOutputMode is marked withStdinJsonFallback", async () => {
  const fallsBack: string[] = [];
  const marked: string[] = [];
  for await (const file of productionSourceFiles(COMMANDS_DIR)) {
    const source = await Deno.readTextFile(file);
    const rel = repoRelative(file);
    if (calls(source, "searchOutputMode")) fallsBack.push(rel);
    if (calls(source, "withStdinJsonFallback")) marked.push(rel);
  }
  assertEquals(
    marked.sort(),
    fallsBack.sort(),
    "a module under src/cli/commands calls searchOutputMode without withStdinJsonFallback on its command, or the reverse",
  );
  assertEquals(fallsBack.length > 0, true);
});
