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

type Label =
  | "filtered"
  | `filtered by its callers, ${string}`
  | `maintenance, because ${string}`;

const FLAGS = "maintenance, because it works out which version is latest";
const ROWS = "maintenance, because it adds, replaces or removes rows";
const ONE_NAME =
  "maintenance, because it asks for one data name of an owner already found";
const RETENTION = "maintenance, because it picks what retention may remove";
const IN_CALLERS = "filtered by its callers, as SHARED_ROWS says";
const HEALTH = "maintenance, because it counts rows for doctor or a check";

/** by the method or constant that holds it: how many queries, and which kind */
const QUERIES: Record<string, readonly [number, Label]> = {
  iterateKeysetRowsOf: [1, IN_CALLERS],
  iterateSortedRowsOf: [1, IN_CALLERS],
  findLatestRow: [1, "filtered"],
  recordedOwners: [1, "filtered"],
  OWNERS_BY_MODEL_NAME_SQL: [1, IN_CALLERS],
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

  PENDING_ROWS_SQL: [1, IN_CALLERS],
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

/** how many reads, which kind, and how many filters they need if fewer */
type Read = readonly [reads: number, label: Label, filters?: number];

/** who reads the rows of a helper or shared query above, which filter nothing */
const SHARED_ROWS: Record<string, Read> = {
  // the store's and its snapshot's
  iterate: [2, "filtered"],
  iterateFiltered: [2, "filtered"],
  iterateSorted: [2, "filtered"],
  ownersByModelName: [1, "filtered"],
  iterateNamespace: [1, ROWS],
  pendingRows: [1, ROWS],
  // helpers over helpers
  iterateRowsOf: [1, IN_CALLERS],
  iterateFilteredRowsOf: [1, IN_CALLERS],
};

const DEFINITIONS = join(
  SRC_DIR,
  "infrastructure",
  "persistence",
  "yaml_definition_repository.ts",
);

const FOUND_FILE = "maintenance, because it looks at a file already found";
const WRITE = "maintenance, because a save replaces the file it reads";

/** where the definition repository reads a file, or takes an index's answer */
const DEFINITION_READS: Record<string, Read> = {
  findById: [1, "filtered"],
  readFound: [1, "filtered"],
  holdsLeftover: [1, "filtered"],
  // both reads go through one filter
  locateAutoDefinitionById: [2, "filtered", 1],
  locateByIdInDir: [1, "filtered"],
  findByIdFromIndex: [1, "filtered"],
  lookUpInIndex: [1, "filtered"],
  readDefinitionEntry: [1, "filtered"],
  readDeclared: [1, "filtered"],

  renamedPath: [1, WRITE],
  declaresOther: [1, WRITE],
  readMergeSource: [2, WRITE],
  readDefinitionText: [1, FOUND_FILE],
};

const HOLDER =
  /^(?: {2}(?:(?:async|private|static) )*(\*?#?[A-Za-z]+)(?:<.*>)?\(|(?:export )?(?:async )?function\*? ?([A-Za-z]+)|(?:export )?const ([A-Za-z_]+))/;

/** what each method or constant has of a pattern; its own declaration is none */
function countByHolder(source: string, wanted: RegExp): Record<string, number> {
  const counts: Record<string, number> = {};
  let holder = "";
  for (const line of source.split("\n")) {
    const match = line.match(HOLDER);
    if (match !== null) holder = match.slice(1).find((g) => g !== undefined)!;
    if (/^(?:export )?(?:async )?function/.test(line)) continue;
    if (wanted.test(line)) counts[holder] = (counts[holder] ?? 0) + 1;
  }
  return counts;
}

function queriesByHolder(source: string): Record<string, number> {
  return countByHolder(source, /\bFROM catalog\b/);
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

Deno.test("catalog reads: every caller of a shared query says whether it leaves out what a refused create left (swamp-club#6615)", async () => {
  const source = await Deno.readTextFile(CATALOG_STORE);
  assertEquals(
    countByHolder(
      source,
      /\biterate\w*RowsOf\(|\((?:OWNERS_BY_MODEL_NAME|PENDING_ROWS)_SQL\)/,
    ),
    Object.fromEntries(
      Object.entries(SHARED_ROWS).map(([holder, [count]]) => [holder, count]),
    ),
    "a caller of an unfiltered helper or shared query was added, moved or " +
      "removed. Label it in SHARED_ROWS. One that answers a user is " +
      "'filtered': pass the rows through #visible.",
  );
  assertFiltered(source, SHARED_ROWS, /\bvisibleRows\(|\.#visible(?:In)?\(/);
});

Deno.test("definition reads: every file or index read says whether it leaves out what a refused create left (swamp-club#6615)", async () => {
  const source = await Deno.readTextFile(DEFINITIONS);
  assertEquals(
    countByHolder(
      source,
      /Deno\.readTextFile\(|\breadDefinitionData\(|\bparseDefinitionText\(|[iI]ndex\.find\w+\(/,
    ),
    Object.fromEntries(
      Object.entries(DEFINITION_READS).map((
        [holder, [count]],
      ) => [holder, count]),
    ),
    "a read of a definition file or index was added, moved or removed. Label " +
      "it in DEFINITION_READS. One that answers a lookup is 'filtered': ask " +
      "isLeftover, or read through readFound.",
  );
  assertFiltered(source, DEFINITION_READS, /\bthis\.isLeftover\(/);
});

/** a holder labelled filtered has the filter itself, for each of its reads */
function assertFiltered(
  source: string,
  reads: Record<string, Read>,
  filter: RegExp,
): void {
  const filters = countByHolder(source, filter);
  assertEquals(
    Object.entries(reads).filter((
      [holder, [reads, label, filtersNeeded = reads]],
    ) => label === "filtered" && (filters[holder] ?? 0) < filtersNeeded).map((
      [holder],
    ) => holder),
    [],
    "labelled 'filtered', but has fewer filters than reads",
  );
}
