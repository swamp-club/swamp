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
import { ownCopyPaths } from "./own_copy_paths.ts";

const MANAGED = {
  skillsDirs: [".kiro/skills"],
  pulledRoot: ".swamp/config/pulled-extensions",
};

Deno.test("ownCopyPaths: moves an extension file from the other pulled root into this checkout's", () => {
  assertEquals(
    ownCopyPaths(".swamp/pulled-extensions/@x/y/models/a.ts", MANAGED),
    [".swamp/config/pulled-extensions/@x/y/models/a.ts"],
  );
  assertEquals(
    ownCopyPaths(".swamp\\pulled-extensions\\@x\\y\\a.ts", {
      ...MANAGED,
      pulledRoot: ".swamp\\config\\pulled-extensions",
    }),
    [".swamp/config/pulled-extensions/@x/y/a.ts"],
  );
});

Deno.test("ownCopyPaths: moves a skill path into this checkout's tool dirs", () => {
  assertEquals(ownCopyPaths(".claude/skills/foo", MANAGED), [
    ".kiro/skills/foo",
  ]);
  assertEquals(
    ownCopyPaths(".swamp/pulled-extensions/skills/foo", MANAGED),
    [".kiro/skills/foo"],
  );
});

Deno.test("ownCopyPaths: is empty for a path already in place, an old flat layout or any other path", () => {
  for (
    const file of [
      ".swamp/config/pulled-extensions/@x/y/a.ts",
      ".swamp/pulled-extensions/models/a.ts",
      "extensions/models/a.ts",
    ]
  ) {
    assertEquals(ownCopyPaths(file, MANAGED), []);
  }
});

Deno.test("ownCopyPaths: never moves a path with a parent segment", () => {
  for (
    const file of [
      ".swamp/pulled-extensions/@x/../../../../.git",
      ".swamp\\pulled-extensions\\@x\\..\\..\\..\\..\\.git",
      ".swamp/pulled-extensions/skills/../../../.git",
      ".claude/skills/../../.git",
    ]
  ) {
    assertEquals(ownCopyPaths(file, MANAGED), [], file);
  }
});
