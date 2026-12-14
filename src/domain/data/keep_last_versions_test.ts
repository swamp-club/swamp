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
import { RESTATES_TAG } from "./data.ts";
import {
  isRestatement,
  specLatestVersions,
  specLatestVersionsSync,
  type VersionFacts,
  versionFactsOf,
  versionsBeyondKeep,
  versionsBeyondKeepSync,
} from "./keep_last_versions.ts";

const restated = (set: number[]) => (version: number): VersionFacts => ({
  restates: set.includes(version),
  marker: false,
});

type Entry = { spec?: string; restates?: boolean; marker?: boolean };

const history = (entries: Record<number, Entry>) => ({
  versions: Object.keys(entries).map(Number),
  describe: (version: number): VersionFacts => ({
    restates: entries[version]?.restates ?? false,
    specName: entries[version]?.spec,
    marker: entries[version]?.marker ?? false,
  }),
});

Deno.test("isRestatement: only the reserved restates tag marks one", () => {
  assertEquals(isRestatement({ [RESTATES_TAG]: "3", type: "resource" }), true);
  assertEquals(isRestatement({ type: "resource", restates: "3" }), false);
  assertEquals(isRestatement(undefined), false);
});

Deno.test("versionFactsOf: reads the spec tag, the restates tag and the marker", () => {
  assertEquals(
    versionFactsOf({ specName: "metrics", [RESTATES_TAG]: "2" }, false),
    { restates: true, specName: "metrics", marker: false },
  );
  assertEquals(versionFactsOf({ specName: "" }, true), {
    restates: false,
    specName: undefined,
    marker: true,
  });
  assertEquals(versionFactsOf(undefined, false), {
    restates: false,
    specName: undefined,
    marker: false,
  });
});

Deno.test("versionsBeyondKeepSync: without restatements keeps the newest N", () => {
  assertEquals(versionsBeyondKeepSync([1, 2, 3, 4, 5], 2, restated([])), [
    1,
    2,
    3,
  ]);
  assertEquals(versionsBeyondKeepSync([3, 1, 2], 5, restated([])), []);
});

Deno.test("versionsBeyondKeepSync: restatements above the cut do not count toward N", () => {
  // v2 is the rebased offline write; v3 restates v1 to keep it latest.
  assertEquals(versionsBeyondKeepSync([1, 2, 3], 1, restated([3])), [1]);
  assertEquals(
    versionsBeyondKeepSync([1, 2, 3, 4, 5, 6], 2, restated([3, 5, 6])),
    [1],
  );
});

Deno.test("versionsBeyondKeepSync: restatements below the N-th observation are removed", () => {
  assertEquals(versionsBeyondKeepSync([1, 2, 3, 4], 1, restated([2])), [
    1,
    2,
    3,
  ]);
});

Deno.test("versionsBeyondKeepSync: the highest version is kept when N is at least 1", () => {
  assertEquals(versionsBeyondKeepSync([1, 2, 3], 1, restated([1, 2, 3])), []);
  assertEquals(versionsBeyondKeepSync([1, 2], 0, restated([])), [1, 2]);
});

Deno.test("versionsBeyondKeepSync: keeps another spec's newest version below the cut", () => {
  const { versions, describe } = history({
    1: { spec: "metrics" },
    2: { spec: "server" },
    3: { spec: "server" },
    4: { spec: "server" },
  });
  assertEquals(versionsBeyondKeepSync(versions, 3, describe), []);
  assertEquals(versionsBeyondKeepSync(versions, 1, describe), [2, 3]);
});

Deno.test("versionsBeyondKeepSync: only the newest version of each spec is kept beyond N", () => {
  const { versions, describe } = history({
    1: { spec: "metrics" },
    2: { spec: "metrics" },
    3: { spec: "server" },
    4: { spec: "server" },
  });
  assertEquals(versionsBeyondKeepSync(versions, 1, describe), [1, 3]);
});

Deno.test("versionsBeyondKeepSync: a marker above ends every spec's protection", () => {
  const deleted = history({
    1: { spec: "metrics" },
    2: { marker: true },
    3: { spec: "server" },
    4: { spec: "server" },
  });
  assertEquals(
    versionsBeyondKeepSync(deleted.versions, 1, deleted.describe),
    [1, 2, 3],
  );
});

Deno.test("versionsBeyondKeepSync: an untagged version is never protected", () => {
  const { versions, describe } = history({
    1: {},
    2: { spec: "server" },
    3: { spec: "server" },
  });
  assertEquals(versionsBeyondKeepSync(versions, 1, describe), [1, 2]);
});

Deno.test("versionsBeyondKeepSync: a restatement is its spec's newest version", () => {
  const { versions, describe } = history({
    1: { spec: "metrics" },
    2: { spec: "metrics", restates: true },
    3: { spec: "server" },
    4: { spec: "server" },
  });
  assertEquals(versionsBeyondKeepSync(versions, 1, describe), [1, 3]);
});

Deno.test("versionsBeyondKeepSync: the version being written releases its spec's previous one", () => {
  const { versions, describe } = history({
    1: { spec: "metrics" },
    2: { spec: "server" },
    3: { spec: "server" },
  });
  assertEquals(versionsBeyondKeepSync(versions, 2, describe), []);
  assertEquals(
    versionsBeyondKeepSync(versions, 2, describe, { specName: "metrics" }),
    [1],
  );
  assertEquals(
    versionsBeyondKeepSync(versions, 0, describe, { marker: true }),
    [1, 2, 3],
  );
});

Deno.test("specLatestVersions: matches the sync walk and stops at the first marker", async () => {
  const { versions, describe } = history({
    1: { spec: "a" },
    2: { marker: true },
    3: { spec: "a" },
    4: { spec: "b" },
    5: { spec: "a" },
  });
  const expected = new Set([5, 4]);
  assertEquals(specLatestVersionsSync(versions, describe), expected);
  assertEquals(await specLatestVersions(versions, describe), expected);
});

Deno.test("versionsBeyondKeep: asks only about versions above the cut when nothing is beyond it", async () => {
  const asked: number[] = [];
  const removed = await versionsBeyondKeep(
    [1, 2, 3, 4],
    5,
    (version) => {
      asked.push(version);
      return Promise.resolve({ restates: false, marker: false });
    },
  );
  assertEquals(removed, []);
  assertEquals(asked, [4, 3, 2, 1]);
});

Deno.test("versionsBeyondKeep: asks about each version once and stops below a marker", async () => {
  const asked: number[] = [];
  const removed = await versionsBeyondKeep(
    [1, 2, 3, 4, 5, 6, 7, 8],
    2,
    (version) => {
      asked.push(version);
      return Promise.resolve({
        restates: version === 7,
        specName: version === 4 ? undefined : "s",
        marker: version === 4,
      });
    },
  );
  assertEquals(removed, [1, 2, 3, 4, 5]);
  assertEquals(asked, [8, 7, 6, 5, 4]);
});
