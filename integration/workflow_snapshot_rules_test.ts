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

import {
  assertPinnedSet,
  isCommentLine,
  productionSourceFiles,
  repoRelative,
  SRC_DIR,
} from "./arch_fitness_helpers.ts";

async function callersOf(pattern: RegExp): Promise<string[]> {
  const callers: string[] = [];
  for await (const filePath of productionSourceFiles(SRC_DIR)) {
    const code = (await Deno.readTextFile(filePath))
      .split("\n")
      .filter((line) => !isCommentLine(line))
      .join("\n");
    if (pattern.test(code)) callers.push(repoRelative(filePath));
  }
  return callers.sort();
}

// these build an aggregate without its schemas, which is sound only for data
// a Workflow snapshot produced
Deno.test("fromValidData is called only while Workflow.fromSnapshot assembles a workflow", async () => {
  assertPinnedSet(
    await callersOf(/\.fromValidData\s*\(|\bfromValidData,/),
    [
      "src/domain/workflows/job.ts",
      "src/domain/workflows/step.ts",
      "src/domain/workflows/workflow.ts",
    ],
    "fromValidData callers",
    "Build workflow parts with fromData; fromValidData skips the schemas and is reserved for Workflow.fromSnapshot.",
  );
});

Deno.test("Workflow.fromSnapshot is called only by the workflow definition cache", async () => {
  assertPinnedSet(
    await callersOf(/Workflow\.fromSnapshot\s*\(/),
    ["src/infrastructure/persistence/workflow_definition_cache.ts"],
    "Workflow.fromSnapshot callers",
    "Read workflows through a WorkflowRepository, which reuses built definitions through workflow_definition_cache.ts.",
  );
});
