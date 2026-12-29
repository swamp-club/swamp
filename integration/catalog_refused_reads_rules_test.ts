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

// a checkout may keep the data of a create that was refused for good; a read
// that answers a user must leave it out, and one that keeps the catalog right
// must still see it

import { assertEquals } from "@std/assert";
import { join } from "@std/path";
import { SRC_DIR } from "./arch_fitness_helpers.ts";

const CATALOG_STORE = join(
  SRC_DIR,
  "infrastructure",
  "persistence",
  "catalog_store.ts",
);

type Label = "filtered" | `maintenance, because ${string}`;

const FLAGS = "maintenance, because it works out which version is latest";
const ROWS = "maintenance, because it adds, replaces or removes rows";
const ONE_NAME =
  "maintenance, because it asks for one data name of an owner already found";
const RETENTION = "maintenance, because it picks what retention may remove";
const HEALTH = "maintenance, because it counts rows for doctor or a check";

/** by the method or constant that holds it: how many queries, and which kind */
const QUERIES: Record<string, readonly [number, Label]> = {
  iterateKeysetRowsOf: [1, "filtered"],
  iterateSortedRowsOf: [1, "filtered"],
  findLatestRow: [1, "filtered"],
  recordedOwners: [1, "filtered"],
  OWNERS_BY_MODEL_NAME_SQL: [1, "filtered"],
  findLatestRowsBySpecName: [2, "filtered"],
  distinctValues: [1, "filtered"],

  FLAG_TOP: [2, FLAGS],
  TARGET_STEP_LATEST: [1, FLAGS],
  STEP_MAX_ROW: [1, FLAGS],
  WHOLE_NAME_RECOMPUTE: [4, FLAGS],
  NEXT_STEP_NAME: [1, FLAGS],
  NEWER_OF_SPEC: [1, FLAGS],
  olderSpecLatestVersions: [2, FLAGS],
  countDuplicateLatest: [2, FLAGS],
  enforceUniqueLatestInChunks: [2, FLAGS],

  PENDING_ROWS_SQL: [1, ROWS],
  "#upsertNewVersionRows": [2, ROWS],
  "#insertNameRows": [1, ROWS],
  replaceModelRows: [2, ROWS],
  dropFormerNamespaces: [2, ROWS],
  "#formerNamespaces": [1, ROWS],
  listPublishedRows: [1, ROWS],
  "#removeVanished": [2, ROWS],
  "#writeUnlessPending": [1, ROWS],
  remove: [1, ROWS],
  settlePending: [1, ROWS],
  clearRows: [2, ROWS],
  clearRowsInSlices: [3, ROWS],
  "#clearNames": [2, ROWS],
  "#reconcileNames": [1, ROWS],
  "#nameContents": [1, ROWS],
  "#removeVersionRows": [1, ROWS],

  pendingVersions: [1, ONE_NAME],
  hasSettledVersion: [1, ONE_NAME],
  latestVersion: [1, ONE_NAME],
  versionKeys: [1, ONE_NAME],
  versionTimes: [1, ONE_NAME],
  latestOwnerVersions: [1, ONE_NAME],
  recordedNames: [1, ONE_NAME],

  rowsCreatedBefore: [1, RETENTION],
  namesOverDeclaredLimit: [2, RETENTION],

  openReadSnapshot: [1, HEALTH],
  dataNameCounts: [1, HEALTH],
  versionKinds: [1, HEALTH],
  count: [1, HEALTH],
  latestRowCountsByType: [2, HEALTH],
  versionRowCounts: [1, HEALTH],
};

const HOLDER =
  /^(?: {2}(?:(?:async|private|static) )*(\*?#?[A-Za-z]+)(?:<.*>)?\(|(?:export )?(?:async )?function\*? ?([A-Za-z]+)|(?:export )?const ([A-Za-z_]+))/;

function queriesByHolder(source: string): Record<string, number> {
  const counts: Record<string, number> = {};
  let holder = "";
  for (const line of source.split("\n")) {
    const match = line.match(HOLDER);
    if (match !== null) holder = match.slice(1).find((g) => g !== undefined)!;
    if (/\bFROM catalog\b/.test(line)) {
      counts[holder] = (counts[holder] ?? 0) + 1;
    }
  }
  return counts;
}

Deno.test("catalog reads: every query over the catalog says whether it leaves out what a refused create left (swamp-club#6615)", async () => {
  const found = queriesByHolder(await Deno.readTextFile(CATALOG_STORE));
  assertEquals(
    found,
    Object.fromEntries(
      Object.entries(QUERIES).map(([holder, [count]]) => [holder, count]),
    ),
    "a query over the catalog table was added, moved or removed. Label it in " +
      "QUERIES. One that answers a user is 'filtered': pass its rows through " +
      "#visible, or add #visibleSql() to its WHERE when it has a LIMIT.",
  );
});

Deno.test("catalog reads: a query in a new method is counted under it", () => {
  assertEquals(
    queriesByHolder(
      "  findNew(name: string) {\n    db.prepare(`SELECT 1 FROM catalog`);\n",
    ),
    { findNew: 1 },
  );
});
