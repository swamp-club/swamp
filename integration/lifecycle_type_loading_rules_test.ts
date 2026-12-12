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
  extractImports,
  isCommentLine,
  productionSourceFiles,
  repoRelative,
  resolveImport,
  SRC_DIR,
} from "./arch_fitness_helpers.ts";

const REGISTRY_FILE = "src/domain/models/model.ts";

const LIFECYCLE_MODULES = new Set([
  "src/domain/models/lifecycle.ts",
  "src/domain/models/lifecycle_store.ts",
]);

// ensureTypeLoaded alone reads a repo extension type as absent until every
// extension loads, so lifecycle code resolves types through getOrLoad
const PINNED_DIRECT_CALLS: readonly string[] = [
  // createModelGetDeps runs ensureLoaded before any lookup
  "src/libswamp/models/get.ts",
];

Deno.test("lifecycle code never calls ensureTypeLoaded directly; it resolves a type through lifecycleTypeDefinition or getOrLoad", async () => {
  const offenders: string[] = [];
  for await (const filePath of productionSourceFiles(SRC_DIR)) {
    const rel = repoRelative(filePath);
    if (rel === REGISTRY_FILE) continue;
    const source = await Deno.readTextFile(filePath);
    const isLifecycleCode = LIFECYCLE_MODULES.has(rel) ||
      extractImports(source).some((spec) =>
        LIFECYCLE_MODULES.has(resolveImport(filePath, spec) ?? "")
      );
    if (!isLifecycleCode) continue;
    const code = source
      .split("\n")
      .filter((line) => !isCommentLine(line))
      .join("\n");
    if (/\bensureTypeLoaded\s*\(/.test(code)) offenders.push(rel);
  }
  assertPinnedSet(
    offenders.sort(),
    PINNED_DIRECT_CALLS,
    "Direct ensureTypeLoaded calls in lifecycle code",
    "Resolve the type with lifecycleTypeDefinition from src/domain/models/lifecycle.ts (or modelRegistry.getOrLoad) instead of ensureTypeLoaded then get.",
  );
});
