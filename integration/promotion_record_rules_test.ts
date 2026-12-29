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
  isCommentLine,
  productionSourceFiles,
  repoRelative,
  SRC_DIR,
} from "./arch_fitness_helpers.ts";

Deno.test("promotion records: only the repository names promotions.json", async () => {
  const naming: string[] = [];
  for await (const path of productionSourceFiles(SRC_DIR)) {
    const lines = (await Deno.readTextFile(path)).split("\n");
    if (
      lines.some((line) =>
        line.includes("promotions.json") && !isCommentLine(line)
      )
    ) {
      naming.push(repoRelative(path));
    }
  }
  assertPinnedSet(
    naming,
    ["src/infrastructure/persistence/promotion_record_file_repository.ts"],
    "Files that name promotions.json",
    "Read and change promotion records through PromotionRecordRepository.",
  );
});
