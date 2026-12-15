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

import { assert, assertEquals } from "@std/assert";
import fc from "fast-check";
import { nameExpiry } from "./spec_lifetime_expiry.ts";

interface Row {
  readonly specName?: string;
  readonly marker: boolean;
  readonly expired: boolean;
}

type History = Map<number, Row>;

const historyArb = (specs: readonly string[]): fc.Arbitrary<History> =>
  fc.array(
    fc.tuple(
      fc.integer({ min: 1, max: 40 }),
      fc.record({
        specName: fc.option(fc.constantFrom(...specs), { nil: undefined }),
        marker: fc.integer({ min: 0, max: 9 }).map((n) => n < 2),
        expired: fc.boolean(),
      }),
    ),
    { minLength: 1, maxLength: 20 },
  ).map((entries) => new Map(entries));

const run = (history: History) =>
  nameExpiry(
    [...history.keys()],
    (version) => {
      const row = history.get(version)!;
      return Promise.resolve({ specName: row.specName, marker: row.marker });
    },
    (version) => Promise.resolve(history.get(version)!.expired),
  );

/** the versions a read by spec returns: no higher version of its spec, no higher marker */
function readBySpec(history: History): Set<number> {
  const rows = [...history];
  return new Set(
    rows.filter(([version, row]) =>
      !row.marker && row.specName !== undefined &&
      !rows.some(([newer, other]) =>
        newer > version && (other.marker || other.specName === row.specName)
      )
    ).map(([version]) => version),
  );
}

const highest = (history: History) => Math.max(...history.keys());

Deno.test("nameExpiry property: one spec expires whole exactly when its latest has", async () => {
  await fc.assert(
    fc.asyncProperty(historyArb(["a"]), async (history) => {
      for (const row of history.values()) {
        if (row.specName === undefined) return;
      }
      const latest = history.get(highest(history))!;
      const expected = latest.marker || !latest.expired ? "none" : "whole";
      assertEquals((await run(history)).kind, expected);
    }),
  );
});

Deno.test("nameExpiry property: a partial expiry never takes a live spec's read-by-spec version", async () => {
  await fc.assert(
    fc.asyncProperty(historyArb(["a", "b", "c"]), async (history) => {
      const result = await run(history);
      if (result.kind !== "specs") return;
      for (const version of readBySpec(history)) {
        if (!history.get(version)!.expired) {
          assert(!result.versions.includes(version));
        }
      }
    }),
  );
});

Deno.test("nameExpiry property: a partial expiry lists nothing at or below the newest marker", async () => {
  await fc.assert(
    fc.asyncProperty(historyArb(["a", "b", "c"]), async (history) => {
      const result = await run(history);
      if (result.kind !== "specs") return;
      const markers = [...history].filter(([, row]) => row.marker).map((
        [version],
      ) => version);
      const newestMarker = markers.length > 0 ? Math.max(...markers) : 0;
      assert(result.versions.every((version) => version > newestMarker));
    }),
  );
});

Deno.test("nameExpiry property: the name goes whole only when every spec's newest version is expired", async () => {
  await fc.assert(
    fc.asyncProperty(historyArb(["a", "b", "c"]), async (history) => {
      const result = await run(history);
      if (result.kind !== "whole") return;
      for (const version of readBySpec(history)) {
        assert(history.get(version)!.expired);
      }
      assert(history.get(highest(history))!.expired);
    }),
  );
});

Deno.test("nameExpiry property: under a live latest the latest's spec and untagged versions stay", async () => {
  await fc.assert(
    fc.asyncProperty(historyArb(["a", "b", "c"]), async (history) => {
      const latest = history.get(highest(history))!;
      if (latest.marker || latest.expired) return;
      const result = await run(history);
      assert(result.kind !== "whole");
      if (result.kind !== "specs") return;
      for (const version of result.versions) {
        const row = history.get(version)!;
        assert(row.specName !== undefined);
        assert(row.specName !== latest.specName);
      }
    }),
  );
});
