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
import {
  FORMATS,
  openJourneyRepo,
  swamp,
} from "./lifecycle_journey_fixture.ts";
import "../src/domain/models/models.ts";

await initializeLogging({});

for (const format of FORMATS) {
  Deno.test(`behavior lifecycle set (format ${format}): after a recorded transition it reports no cleared lost transition in --json`, async () => {
    await using repo = await openJourneyRepo(format);
    await swamp(repo, ["model", "create", repo.journeyType.normalized, "j"]);
    const submitted = await swamp(repo, [
      "model",
      "method",
      "run",
      "j",
      "submit",
    ]);
    assertEquals(submitted.ok, true);

    const set = await swamp(repo, ["model", "lifecycle", "set", "j", "draft"]);
    assertEquals(set.ok, true);
    assertEquals(set.json?.state, "draft");
    assertEquals(set.json?.previousState, "review");
    assertEquals("settledRunId" in (set.json ?? {}), false);
  });
}
