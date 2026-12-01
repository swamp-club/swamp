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
  productionSourceFiles,
  repoRelative,
  SRC_DIR,
} from "./arch_fitness_helpers.ts";

const FILE_LOCK_CALL =
  /\.(?:tryLockSync|tryLock|lockSync|lock)\((?:true|false|exclusive)?\)/;

const RELEASES_BY_UNLOCK = /\bunlockAndClose\(|\.unlock(?:Sync)?\(\)/;

async function locksReleasedByCloseAlone(): Promise<string[]> {
  const files: string[] = [];
  for await (const path of productionSourceFiles(SRC_DIR)) {
    const source = await Deno.readTextFile(path);
    if (FILE_LOCK_CALL.test(source) && !RELEASES_BY_UNLOCK.test(source)) {
      files.push(repoRelative(path));
    }
  }
  return files.sort();
}

const PINNED_CLOSE_ALONE: readonly string[] = [
  "src/infrastructure/datastore_v3/interrupted_writer_recovery.ts",
  "src/infrastructure/datastore_v3/sqlite_read_model.ts",
  "src/infrastructure/persistence/server_credential_repository.ts",
  "src/infrastructure/persistence/workflow_run_index.ts",
];

Deno.test("file locks: production source releases a file lock by unlocking it, not by closing it alone", async () => {
  assertPinnedSet(
    await locksReleasedByCloseAlone(),
    PINNED_CLOSE_ALONE,
    "Files that take a file lock and release it by close alone",
    "A child spawned elsewhere in the process shares an open lock until its\n" +
      "exec, so a close alone can leave a released lock held. Release it\n" +
      "with unlockAndClose from src/infrastructure/persistence/unlock_and_close.ts.",
  );
});
