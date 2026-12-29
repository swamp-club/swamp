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
import {
  assertPinnedSet,
  countedKeys,
  isCommentLine,
  productionSourceFiles,
  repoRelative,
  topLevelOwners,
} from "./arch_fitness_helpers.ts";

const ROOT = join(fromFileUrl(import.meta.url), "..", "..");
const SRC_DIR = join(ROOT, "src");

// each re-lists a data name's versions and then writes its latest marker, so
// a caller without the behavior's lock can move latest back over a newer write
const LATEST_REWRITE =
  /\.(collectGarbage|collectDeclaredGarbageBatch|collectNameGarbage|writeLatestMarker|resetLatestMarkerToReadable|rollBackToReadable)\s*\(/;

const DECLARATION =
  /^\s*(export\s+)?(private\s+|public\s+)?(async\s+)?(function\s+)?\w+\s*\(.*\)\s*:?.*\{?\s*$/;

function rewrites(line: string): boolean {
  return !isCommentLine(line) && LATEST_REWRITE.test(line) &&
    !(DECLARATION.test(line) && !line.includes("."));
}

Deno.test("rewrites: matches calls, not comments or declarations", () => {
  assertEquals(rewrites("  await repo.collectGarbage(type, modelId);"), true);
  assertEquals(
    rewrites("      const result = await this.collectNameGarbage("),
    true,
  );
  assertEquals(
    rewrites("    await dataRepo.resetLatestMarkerToReadable("),
    true,
  );
  assertEquals(rewrites("  // repo.collectGarbage(type, modelId)"), false);
  assertEquals(rewrites("  private async collectNameGarbage("), false);
  assertEquals(rewrites("  async rollBackToReadable("), false);
});

async function rewritingOwners(): Promise<string[]> {
  const keys: string[] = [];
  for await (const filePath of productionSourceFiles(SRC_DIR)) {
    const lines = (await Deno.readTextFile(filePath)).split("\n");
    const owners = topLevelOwners(lines);
    lines.forEach((line, i) => {
      if (rewrites(line)) keys.push(`${repoRelative(filePath)}:${owners[i]}`);
    });
  }
  return countedKeys(keys);
}

const LOCKED_PINNED = [
  // the doctor takes the model locks, then the global lock, before repairing
  "src/cli/commands/doctor_datastores.ts:createUnreadableVersionsRepairDeps",
  // delegates to the persistent repository; its callers hold the lock
  "src/domain/data/composite_data_repository.ts:CompositeUnifiedDataRepository (x2)",
  // retention's try-lock per behavior, data gc's global lock, and a dry run
  "src/domain/data/data_lifecycle_service.ts:DefaultDataLifecycleService (x3)",
  // builds a test datastore no other process writes
  "src/infrastructure/datastore_v3/migration/v2_store_fixture.ts:v2StoreFixture",
  // internal: reached only through the pinned public entry points above
  "src/infrastructure/persistence/unified_data_repository.ts:FileSystemUnifiedDataRepository (x8)",
  // called by the doctor's repair, under its locks
  "src/infrastructure/persistence/v2_index_damage_scan.ts:repairV2DataName",
  // inside a method run, whose caller holds the behavior's lock
  "src/libswamp/data/gc.ts:autoGc",
];

Deno.test("latest marker rewrites: every call site runs under the behavior's lock or the datastore's global lock", async () => {
  assertPinnedSet(
    await rewritingOwners(),
    LOCKED_PINNED,
    "latest marker rewrite call sites",
    "A call that re-lists a data name's versions and writes its latest marker must hold the behavior's lock (a run, or retention's try-lock) or the datastore's global lock, or another writer's newer version loses latest. Take the lock, then pin the site here with a comment naming it.",
  );
});
