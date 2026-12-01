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
import { join } from "@std/path";
import { ArchivePathAliases } from "../src/domain/extensions/archive_path_aliases.ts";

const PAIRS: [string, string][] = [
  ["cost", "COST"],
  ["cost", "coſt"],
  ["café", "café"],
  ["straße", "strasse"],
  ["straße", "straẞe"],
  ["Kelvin", "kelvin"],
  ["áͅ", "áͅ"],
  ["manifest.yaml", "manifeﬆ.yaml"],
  ["cost", "cost."],
  ["cost", "cost "],
  ["cost", "cost. ."],
  ["cost", "cost::$DATA"],
  ["cost", "co‍st"],
  ["µ", "μ"],
  ["ı", "i"],
  ["İ", "i"],
  ["Ａ", "ａ"],
  ["cost", "costs"],
];

// the host's own file system decides, so the rule is checked on each system the suite runs on
Deno.test("ArchivePathAliases: every pair this file system opens as one file is refused", async () => {
  const merged: string[] = [];
  for (const [first, second] of PAIRS) {
    const dir = await Deno.makeTempDir({ prefix: "swamp_alias_fs_" });
    try {
      await Deno.writeTextFile(join(dir, first), "first");
      try {
        await Deno.writeTextFile(`${dir}/${second}`, "second");
      } catch {
        continue; // a name this system cannot write can replace nothing
      }
      if (await Deno.readTextFile(join(dir, first)) !== "second") continue;
      merged.push(second);
      const aliases = new ArchivePathAliases();
      aliases.refusal(`extension/files/${first}`);
      assertEquals(
        aliases.refusal(`extension/files/${second}`) !== undefined,
        true,
        `${JSON.stringify([first, second])} is one file here`,
      );
    } finally {
      await Deno.remove(dir, { recursive: true });
    }
  }
  if (Deno.build.os === "darwin" || Deno.build.os === "windows") {
    assertEquals(merged.includes("COST"), true);
  }
  if (Deno.build.os === "windows") {
    assertEquals(merged.includes("cost."), true);
  }
});
