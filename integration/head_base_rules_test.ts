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
import { join } from "@std/path";
import {
  assertPinnedSet,
  isCommentLine,
  productionSourceFiles,
  repoRelative,
  SRC_DIR,
} from "./arch_fitness_helpers.ts";

const READER = join(SRC_DIR, "infrastructure/datastore_v3/head_base_reader.ts");

/** production files that start a Worker, each with its reason */
const PINNED_WORKERS: readonly string[] = [
  // its source is a string in the module, so the bundle carries it; it builds
  // an index, slow on a large store, off the thread that renews serve's lease
  "src/infrastructure/datastore_v3/base_files_owner_index.ts",
];

export function workerStarters(
  files: ReadonlyMap<string, string>,
): string[] {
  return [...files].filter(([, source]) =>
    source.split("\n").some((line) =>
      !isCommentLine(line) && /\bnew Worker\(/.test(line)
    )
  ).map(([rel]) => rel).sort();
}

/**
 * The member trusts a head base exactly as far as a paged base: every entry
 * goes through the paged base's parser, and nothing in the reader writes a
 * file, opens a database or names a path itself.
 */
export function headBaseReaderBreaches(source: string): string[] {
  const breaches: string[] = [];
  if (!/\bobservedBaseEntryFromJSON\(/.test(source)) {
    breaches.push("entries are not parsed by observedBaseEntryFromJSON");
  }
  for (const line of source.split("\n")) {
    if (isCommentLine(line)) continue;
    for (
      const sink of [
        /\bDeno\.(?:writeFile|writeTextFile|open|create|mkdir|rename|remove|symlink)\w*\(/,
        /\bnew DatabaseSync\(/,
        /@std\/path/,
        /\bJSON\.parse\([^)]*\)\s*as\b/,
      ]
    ) {
      if (sink.test(line)) breaches.push(line.trim());
    }
  }
  return breaches;
}

Deno.test("head base: only the pinned production files start a Worker", async () => {
  const files = new Map<string, string>();
  for await (const path of productionSourceFiles(SRC_DIR)) {
    files.set(repoRelative(path), await Deno.readTextFile(path));
  }
  assertPinnedSet(
    workerStarters(files),
    PINNED_WORKERS,
    "production Worker starts",
    "The release binary is bundled, and a Worker's module named by URL is " +
      "not in the bundle: run the work in-process, or bundle it as its own " +
      "entry and pin it here with its reason.",
  );
});

Deno.test("head base: the member's reader stages entries only through the paged base's parser", async () => {
  assertEquals(headBaseReaderBreaches(await Deno.readTextFile(READER)), []);
});

Deno.test("head base: the rules catch what they guard against", () => {
  assertEquals(
    workerStarters(new Map([["a.ts", "const w = new " + "Worker(url);"]])),
    ["a.ts"],
  );
  assert(
    headBaseReaderBreaches("const e = JSON.parse(line) as Entry;").length > 0,
  );
  assert(
    headBaseReaderBreaches(
      "observedBaseEntryFromJSON(x);\nawait Deno.writeFile(p, b);",
    ).length > 0,
  );
});

/** production files that open a commit store with `replayed: true` */
const PINNED_REPLAYED: readonly string[] = [
  // mirrors a log that already validated every commit
  "src/infrastructure/datastore_v3/head_base/head_base_fold.ts",
];

Deno.test("head base: only the fold opens a commit store that appends as a replay", async () => {
  const opens: string[] = [];
  for await (const path of productionSourceFiles(SRC_DIR)) {
    const source = await Deno.readTextFile(path);
    if (/SqliteCommitStore\.open\([^;]*?\breplayed:\s*true\b/s.test(source)) {
      opens.push(repoRelative(path));
    }
  }
  assertPinnedSet(
    opens.sort(),
    PINNED_REPLAYED,
    "commit stores opened to append as a replay",
    "A replayed store skips the version-reuse check: open one only to mirror " +
      "a log that already validated every commit, and pin it here.",
  );
});
