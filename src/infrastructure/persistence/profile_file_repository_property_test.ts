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
import fc from "fast-check";
import { join } from "@std/path";
import type { ProfileChanges } from "../../domain/profile/profile_repository.ts";
import { ProfileFileRepository } from "./profile_file_repository.ts";

// keys as a person may type them, some naming the same profile twice
const TYPED = ["prod", "9", '"9"', "true", "1.5", '"1.5"', "a-b", "'true'"];
const NAMES = ["prod", "9", "true", "1.5", "a-b", "new"];

const settings = fc.record({
  server: fc.constantFrom("wss://a.example", "wss://b.example"),
  timeoutMs: fc.integer({ min: 1, max: 9 }),
  later: fc.constantFrom("kept", 7),
}, { requiredKeys: [] });

const edit = fc.record({
  name: fc.constantFrom(...NAMES),
  changes: fc.option(
    fc.record({
      server: fc.constantFrom("wss://c.example", null),
      description: fc.constantFrom("d", null),
    }, { requiredKeys: [] }),
  ),
});

function written(entries: readonly (readonly [string, object])[]): string {
  return "# servers\nprofiles:\n" +
    entries.map(([key, held]) =>
      `  ${key}:\n` + Object.entries(held).map(([k, v]) => `    ${k}: ${v}\n`)
        .join("")
    ).join("");
}

Deno.test("ProfileFileRepository: any edit reads back as checked and leaves every other profile alone", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const repository = new ProfileFileRepository(dir);
    const all = async () =>
      Object.fromEntries(
        (await repository.list()).map((entry) =>
          entry.kind === "valid"
            ? [entry.profile.name, [
              entry.profile.settings,
              entry.profile.unknownKeys,
            ]]
            : [entry.name, entry.problem]
        ),
      );
    await fc.assert(
      fc.asyncProperty(
        fc.uniqueArray(fc.tuple(fc.constantFrom(...TYPED), settings), {
          selector: ([key]) => key,
        }),
        fc.array(edit, { minLength: 1, maxLength: 4 }),
        async (entries, edits) => {
          await Deno.writeTextFile(
            join(dir, "profiles.yaml"),
            written(entries),
          );
          for (const { name, changes } of edits) {
            const { [name]: before, ...others } = await all();
            if (changes === null) {
              assertEquals(await repository.remove(name), before !== undefined);
              assertEquals(await all(), others);
              continue;
            }
            const held = (before?.[0] ?? {}) as object;
            const expected = Object.fromEntries(
              Object.entries({ ...held, ...changes })
                .filter(([, value]) => value !== null),
            );
            await repository.update(name, changes as ProfileChanges);
            const { [name]: after, ...rest } = await all();
            assertEquals(after, [expected, before?.[1] ?? []]);
            assertEquals(rest, others);
          }
        },
      ),
      { numRuns: 200 },
    );
  } finally {
    const cleanup = Deno.remove(dir, { recursive: true });
    await (Deno.build.os === "windows" ? cleanup.catch(() => {}) : cleanup);
  }
});
