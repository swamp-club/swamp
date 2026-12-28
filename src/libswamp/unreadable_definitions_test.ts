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
import { assertEquals, assertStringIncludes } from "@std/assert";
import { basename, join, resolve } from "@std/path";
import type { UnreadableConfigFile } from "../domain/unreadable_config_file.ts";
import { sanitizeErrorForClient } from "../serve/handlers/shared.ts";
import { behaviorOrphaned } from "./errors.ts";
import { describeUnreadableFiles } from "./unreadable_definitions.ts";

const repoDir = resolve("/home/someone/repo");

function fileIn(root: string, name: string): UnreadableConfigFile {
  return { path: join(root, name), root, reason: "empty" };
}

Deno.test("describeUnreadableFiles: names a file relative to the repository", () => {
  assertEquals(
    describeUnreadableFiles(
      [fileIn(join(repoDir, "models"), "sh1.yaml")],
      repoDir,
    ),
    {
      text: `${join("models", "sh1.yaml")} (empty)`,
      paths: [join("models", "sh1.yaml")],
    },
  );
});

Deno.test("describeUnreadableFiles: a root outside the repository is named without its absolute path", () => {
  const root = resolve("/home/someone/store/auto-definitions");
  const described = describeUnreadableFiles([fileIn(root, "a.yaml")], repoDir);
  assertEquals(described.paths, [join(basename(root), "a.yaml")]);
});

Deno.test("describeUnreadableFiles: names a few files and counts the rest", () => {
  const root = join(repoDir, "models");
  const files = Array.from({ length: 8 }, (_, i) => fileIn(root, `${i}.yaml`));
  const { text: described } = describeUnreadableFiles(files, repoDir);
  assertStringIncludes(described, "4.yaml");
  assertEquals(described.includes("5.yaml"), false);
  assertStringIncludes(described, "and 3 more");
});

Deno.test("behaviorOrphaned: a client of serve is told which file may hold the definition", () => {
  const swampDir = join(repoDir, ".swamp", "auto-definitions");
  const error = behaviorOrphaned(
    "sh1",
    [{ modelType: "command/shell", modelId: "id-1", modelName: "sh1" }],
    false,
    false,
    describeUnreadableFiles([fileIn(swampDir, "sh1.yaml")], repoDir),
  );
  assertEquals(sanitizeErrorForClient(new Error(error.message)), error.message);
});
