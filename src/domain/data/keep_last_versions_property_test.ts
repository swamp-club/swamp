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
import {
  type VersionFacts,
  versionsBeyondKeep,
  versionsBeyondKeepSync,
  type WrittenVersion,
} from "./keep_last_versions.ts";

type History = Map<number, VersionFacts>;

const factsArb: fc.Arbitrary<VersionFacts> = fc.record({
  restates: fc.boolean(),
  specName: fc.option(fc.constantFrom("a", "b", "c"), { nil: undefined }),
  marker: fc.integer({ min: 0, max: 9 }).map((n) => n < 3),
});

const historyArb: fc.Arbitrary<History> = fc
  .array(fc.tuple(fc.integer({ min: 1, max: 60 }), factsArb), {
    maxLength: 25,
  })
  .map((entries) => new Map(entries));

const writtenArb: fc.Arbitrary<WrittenVersion | undefined> = fc.option(
  fc.record({
    specName: fc.option(fc.constantFrom("a", "b", "c"), { nil: undefined }),
    marker: fc.boolean(),
  }),
  { nil: undefined },
);

/**
 * the read by spec, restated from SPEC_LATEST_ROWS rather than from the walk:
 * no higher version of the same spec and no higher marker; untagged versions
 * excluded as olderSpecLatestVersions excludes them
 */
function readBySpec(history: History, written?: WrittenVersion): Set<number> {
  const rows = [...history].map(([version, facts]) => ({ version, ...facts }));
  if (written) {
    rows.push({
      version: Number.MAX_SAFE_INTEGER,
      restates: false,
      specName: written.specName,
      marker: written.marker ?? false,
    });
  }
  return new Set(
    rows
      .filter((row) =>
        !row.marker && row.specName !== undefined &&
        row.version !== Number.MAX_SAFE_INTEGER &&
        !rows.some((newer) =>
          newer.version > row.version &&
          (newer.marker || newer.specName === row.specName)
        )
      )
      .map((row) => row.version),
  );
}

const describeIn = (history: History) => (version: number) =>
  history.get(version)!;

Deno.test("versionsBeyondKeepSync: never removes a version a read by spec returns, and that read is unchanged", () => {
  fc.assert(
    fc.property(
      historyArb,
      fc.integer({ min: 0, max: 8 }),
      writtenArb,
      (history, keep, written) => {
        const removed = versionsBeyondKeepSync(
          [...history.keys()],
          keep,
          describeIn(history),
          written,
        );
        const before = readBySpec(history, written);
        for (const version of removed) {
          assertEquals(before.has(version), false);
        }
        const after = new Map(history);
        for (const version of removed) after.delete(version);
        assertEquals(readBySpec(after, written), before);
      },
    ),
    { numRuns: 500 },
  );
});

Deno.test("versionsBeyondKeepSync: with one spec and no markers the result is the keep-last-N rule", () => {
  fc.assert(
    fc.property(
      fc.uniqueArray(fc.integer({ min: 1, max: 60 }), { maxLength: 25 }),
      fc.array(fc.boolean(), { minLength: 25, maxLength: 25 }),
      fc.integer({ min: 1, max: 8 }),
      (versions, restates, keep) => {
        const history: History = new Map(
          versions.map((version, i) => [version, {
            restates: restates[i],
            specName: "a",
            marker: false,
          }]),
        );
        const descending = [...versions].sort((a, b) => b - a);
        let kept = 0;
        let cut = 0;
        while (cut < descending.length && kept < keep) {
          if (!restates[versions.indexOf(descending[cut])]) kept++;
          cut++;
        }
        const expected = descending.slice(cut).reverse();
        assertEquals(
          versionsBeyondKeepSync(versions, keep, describeIn(history)),
          expected,
        );
      },
    ),
    { numRuns: 300 },
  );
});

Deno.test("versionsBeyondKeepSync: keeps at most one version per spec beyond the cut", () => {
  fc.assert(
    fc.property(historyArb, fc.integer({ min: 0, max: 8 }), (history, keep) => {
      const versions = [...history.keys()];
      const removed = new Set(
        versionsBeyondKeepSync(versions, keep, describeIn(history)),
      );
      const beyondCut = versionsBeyondKeepSync(
        versions,
        keep,
        (version) => ({ ...history.get(version)!, specName: undefined }),
      );
      const keptBeyond = beyondCut.filter((v) => !removed.has(v));
      const specs = keptBeyond.map((v) => history.get(v)!.specName);
      assertEquals(new Set(specs).size, specs.length);
    }),
    { numRuns: 300 },
  );
});

Deno.test("versionsBeyondKeep: agrees with versionsBeyondKeepSync", async () => {
  await fc.assert(
    fc.asyncProperty(
      historyArb,
      fc.integer({ min: 0, max: 8 }),
      writtenArb,
      async (history, keep, written) => {
        const versions = [...history.keys()];
        const describe = describeIn(history);
        assertEquals(
          await versionsBeyondKeep(
            versions,
            keep,
            (v) => Promise.resolve(describe(v)),
            written,
          ),
          versionsBeyondKeepSync(versions, keep, describe, written),
        );
      },
    ),
    { numRuns: 300 },
  );
});
