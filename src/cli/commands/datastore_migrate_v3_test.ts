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
import { Command } from "@cliffy/command";
import { exists } from "@std/fs";
import { join } from "@std/path";
import { initializeLogging } from "../../infrastructure/logging/logger.ts";
import "../../domain/models/models.ts";
import { RepoPath } from "../../domain/repo/repo_path.ts";
import { RepoMarkerRepository } from "../../infrastructure/persistence/repo_marker_repository.ts";
import { v2StoreFixture } from "../../infrastructure/datastore_v3/migration/v2_store_fixture.ts";
import { createDatastoreMigrateV3Command } from "./datastore_migrate_v3.ts";

await initializeLogging({});

let scans = 0;
const noOtherSwamp = () => {
  scans++;
  return Promise.resolve([]);
};

async function migrateV3(args: string[]): Promise<void> {
  const root = new Command()
    .globalOption("--json", "JSON output")
    .command(
      "migrate-v3",
      createDatastoreMigrateV3Command({ scan: noOtherSwamp }),
    );
  const originalLog = console.log;
  console.log = () => {};
  try {
    await root.parse(["migrate-v3", ...args, "--json"]);
  } finally {
    console.log = originalLog;
  }
}

async function datastoreFormat(repoDir: string): Promise<number | undefined> {
  const marker = await new RepoMarkerRepository().read(
    RepoPath.create(repoDir),
  );
  return marker?.datastore?.format;
}

// on Windows a handle the command path left open under .swamp/data would stop
// the cut-over's rename with os error 5
Deno.test("datastore migrate-v3: rehearse, cutover and revert run through the command, and revert restores v2 (swamp-club#5459)", async () => {
  await using store = await v2StoreFixture([
    { kind: "save", model: 0, name: 0, bytes: 100, keep: 10 },
    { kind: "save", model: 0, name: 0, bytes: 200, keep: 10 },
  ]);
  await new RepoMarkerRepository().write(RepoPath.create(store.repoDir), {
    swampVersion: "test",
    initializedAt: new Date(0).toISOString(),
  });
  const target = join(store.repoDir, "v3");
  const common = ["--repo-dir", store.repoDir];

  await migrateV3(["rehearse", "--target", target, ...common]);
  scans = 0;
  await migrateV3(["cutover", "--target", target, ...common]);
  // the cut-over scans before the freeze and again in its guard
  assertEquals(scans, 2);
  assertEquals(await datastoreFormat(store.repoDir), 3);
  assertEquals(await exists(join(store.datastoreRoot, "data")), false);

  scans = 0;
  await migrateV3(["revert", ...common]);
  assertEquals(scans, 1);
  assertEquals(await datastoreFormat(store.repoDir), undefined);
  assertEquals(await exists(join(store.datastoreRoot, "data")), true);
});
