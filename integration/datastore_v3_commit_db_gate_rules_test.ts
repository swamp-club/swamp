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

/**
 * an install renames a restored file over commits.db only while no connection
 * holds its gate, so every commits.db connection opens through the gate's
 * helper; pinned by file and top-level declaration
 */

import { join } from "@std/path";
import {
  assertPinnedSet,
  countedKeys,
  isCommentLine,
  productionSourceFiles,
  repoRelative,
  SRC_DIR,
  topLevelOwners,
} from "./arch_fitness_helpers.ts";

const PINNED = [
  // the helper itself
  "src/infrastructure/datastore_v3/commits_db_gate.ts :: openGatedDatabase",
  // a restore's or a verify's temp file, never a copy in place
  "src/infrastructure/datastore_v3/litestream/litestream_restorer.ts :: checkDatabase",
  // not commits.db: the read model's state, the outbox, the touched-scope
  // journal and serve's upstream state
  "src/infrastructure/datastore_v3/read_model_state.ts :: ReadModelState",
  "src/infrastructure/datastore_v3/serve_upstream_state.ts :: openStateDatabase",
  "src/infrastructure/datastore_v3/sqlite_commit_outbox.ts :: countPendingOutboxEntries",
  "src/infrastructure/datastore_v3/sqlite_commit_outbox.ts :: openOutboxDatabase",
  "src/infrastructure/datastore_v3/touched_scope_journal.ts :: TouchedScopeJournal (x2)",
  "src/infrastructure/datastore_v3/v3_datastore.ts :: v3CheckoutFilterRefusal",
  // a Worker's index build on an open store's file, inside that store's queue:
  // the store's own connection holds the gate shared until the build ends
  "src/infrastructure/datastore_v3/base_files_owner_index.ts :: WORKER_SOURCE",
  // not commits.db: v2's catalog, opened read-only by the migration
  "src/infrastructure/datastore_v3/migration/v2_filesystem_source.ts :: pendingVersions",
  "src/infrastructure/datastore_v3/migration/v2_repository_enumerator.ts :: v2PendingVersions",
];

Deno.test("datastore v3: every commits.db connection opens under its gate (swamp-club#5196)", async () => {
  const keys: string[] = [];
  for await (
    const file of productionSourceFiles(
      join(SRC_DIR, "infrastructure", "datastore_v3"),
    )
  ) {
    const lines = (await Deno.readTextFile(file)).split("\n");
    const owners = topLevelOwners(lines);
    lines.forEach((line, i) => {
      if (isCommentLine(line)) return;
      if (/\bnew DatabaseSync\s*\(/.test(line)) {
        keys.push(`${repoRelative(file)} :: ${owners[i]}`);
      }
    });
  }
  assertPinnedSet(
    countedKeys(keys.sort()),
    PINNED,
    "Connections opened in src/infrastructure/datastore_v3 outside the commits.db gate",
    "Open a commits.db, read-only included, with openGatedDatabase or " +
      "withGatedDatabase from commits_db_gate.ts: a connection outside the " +
      "gate can stay on the old file when an install renames a new one over " +
      "it. Pin a site here only when it never opens a commits.db.",
  );
});
