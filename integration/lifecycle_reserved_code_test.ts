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
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import { openJourneyRepo, swamp } from "./lifecycle_journey_fixture.ts";
import "../src/domain/models/models.ts";

await initializeLogging({});

Deno.test("data delete and data rename refuse a behavior's lifecycle records with code lifecycle_reserved in --json", async () => {
  await using repo = await openJourneyRepo(3);
  const created = await swamp(repo, [
    "model",
    "create",
    repo.journeyType.normalized,
    "j",
  ]);
  assertEquals(created.ok, true);
  assertEquals(
    (await swamp(repo, ["model", "method", "run", "j", "submit"])).ok,
    true,
  );

  for (const name of ["_lifecycle", "_lifecycle_intent"]) {
    const deleted = await swamp(repo, ["data", "delete", "j", name, "--yes"]);
    assertEquals(
      [deleted.ok, deleted.code],
      [false, "lifecycle_reserved"],
      name,
    );
    const renamed = await swamp(repo, ["data", "rename", "j", name, "moved"]);
    assertEquals(
      [renamed.ok, renamed.code],
      [false, "lifecycle_reserved"],
      name,
    );
  }
});

Deno.test("data delete of a missing item keeps its envelope as before, with no code", async () => {
  await using repo = await openJourneyRepo(3);
  await swamp(repo, ["model", "create", repo.journeyType.normalized, "j"]);
  const deleted = await swamp(repo, [
    "data",
    "delete",
    "j",
    "nothing",
    "--yes",
  ]);
  assertEquals([deleted.ok, deleted.code], [false, undefined]);
});
