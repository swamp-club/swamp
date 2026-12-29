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

import { assertEquals, assertStringIncludes } from "@std/assert";
import { prunedByOlderServe } from "./data_prune.ts";

Deno.test("data prune: a serve that does not say what it left out is warned about when it pruned something (swamp-club#6615)", () => {
  assertStringIncludes(
    prunedByOlderServe({ modelsReclaimed: 2, dryRun: false }) ?? "",
    "may have included data others recorded",
  );
  assertStringIncludes(
    prunedByOlderServe({ modelsReclaimed: 2, dryRun: true }) ?? "",
    "would include data others recorded",
  );
  assertEquals(prunedByOlderServe({ modelsReclaimed: 0 }), undefined);
  assertEquals(
    prunedByOlderServe({ modelsReclaimed: 2, leftOut: [] }),
    undefined,
  );
});
