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
import fc from "fast-check";
import { extractContentMetadata } from "./extension_content_extractor.ts";
import { unlistedMethods } from "./method_listing_gap.ts";

const keyArb = fc.stringMatching(/^[a-z][a-zA-Z0-9]{0,8}$/);

// resolved forms are read from the file; imported and spread forms are not
const entryArb = fc.record({
  key: keyArb,
  form: fc.constantFrom("inline", "const", "imported", "importedSpread"),
});

const entriesArb = fc.uniqueArray(entryArb, {
  minLength: 1,
  maxLength: 8,
  selector: (e) => e.key,
});

function render(entries: { key: string; form: string }[]): string {
  const prelude: string[] = [];
  const lines: string[] = [];
  entries.forEach(({ key, form }, i) => {
    if (form === "inline") {
      lines.push(`    ${key}: { description: "d ${key}" },`);
    } else if (form === "const") {
      prelude.push(`const DEF_${i} = { description: "d ${key}" };`);
      lines.push(`    ${key}: DEF_${i},`);
    } else if (form === "imported") {
      prelude.push(`import { IMPORTED_${i} } from "./_lib/m${i}.ts";`);
      lines.push(`    ${key}: IMPORTED_${i},`);
    } else {
      prelude.push(`import { SPREAD_${i} } from "./_lib/s${i}.ts";`);
      lines.push(`    ...SPREAD_${i},`);
    }
  });
  return [
    ...prelude,
    "export const model = {",
    '  type: "@acme/thing",',
    '  version: "2026.12.02.1",',
    "  methods: {",
    ...lines,
    "  },",
    "};",
  ].join("\n");
}

Deno.test("unlistedMethods: flags exactly the keys the listing could not read and the spreads it left out", async () => {
  const tmpDir = await Deno.makeTempDir();
  try {
    const file = join(tmpDir, "model.ts");
    await fc.assert(
      fc.asyncProperty(entriesArb, async (entries) => {
        const source = render(entries);
        await Deno.writeTextFile(file, source);
        const listed = (await extractContentMetadata([file], tmpDir, []))
          .models[0].methods.map((m) => [m.name, m.description]);

        const bare = entries.filter((e) => e.form === "imported").map((e) =>
          e.key
        );
        const omitted = entries.flatMap((e, i) =>
          e.form === "importedSpread" ? [`...SPREAD_${i}`] : []
        );
        assertEquals(
          unlistedMethods(source),
          bare.length + omitted.length === 0
            ? null
            : { bare, omitted, arguments: [], overLimit: [] },
        );
        assertEquals(
          listed,
          entries.filter((e) => e.form !== "importedSpread").map((e) => [
            e.key,
            e.form === "imported" ? "" : `d ${e.key}`,
          ]),
        );
      }),
    );
  } finally {
    await Deno.remove(tmpDir, { recursive: true });
  }
});
