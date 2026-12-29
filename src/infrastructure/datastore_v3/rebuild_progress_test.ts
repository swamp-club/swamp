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
import { RebuildProgress } from "./rebuild_progress.ts";

Deno.test("RebuildProgress.report: reports a new phase at once and the same phase at most once an interval, with its percentage (swamp-club#5234)", () => {
  let now = 0;
  const lines: string[] = [];
  const progress = new RebuildProgress(
    (line) => lines.push(line),
    () => now,
    10,
  );
  progress.report("staging the base", "3 pages read at position 7");
  now = 5;
  progress.report("staging the base", "6 pages read at position 7");
  progress.report("writing files", "1 of 4 files", 0.25);
  now = 9;
  progress.report("writing files", "2 of 4 files", 0.5);
  now = 15;
  progress.report("writing files", "4 of 4 files", 1);
  progress.report("applying the catalog", "0 of 0 names", 0 / 0);
  assertEquals(lines, [
    "Rebuilding the local read model: staging the base, 3 pages read at position 7",
    "Rebuilding the local read model: writing files, 1 of 4 files (25%)",
    "Rebuilding the local read model: writing files, 4 of 4 files (100%)",
    "Rebuilding the local read model: applying the catalog, 0 of 0 names",
  ]);
});
